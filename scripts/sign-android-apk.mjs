// 给已构建的 Android APK 换用固定发布签名，并校验证书指纹。
//
// 为什么不在 Gradle 里配 signingConfig：
//   1. 本地/CI 都可能在没有密钥的环境里只跑 assembleDebug，Gradle 配置期不应因为
//      缺密钥直接失败；
//   2. APK 是 assembleRelease 的产物，签名是独立一步 —— 先编再签，失败点更清楚；
//   3. 同一套逻辑要同时服务普通版与 +mesh 版，放在脚本里只维护一份。
//
// 用法：
//   CFPILOT_ANDROID_KEYSTORE=/path/to/release.jks \
//   CFPILOT_ANDROID_STORE_PASS=... CFPILOT_ANDROID_KEY_PASS=... \
//   CFPILOT_ANDROID_KEY_ALIAS=cfpilot CFPILOT_ANDROID_CERT_SHA256=AA:BB:... \
//   node scripts/sign-android-apk.mjs path/to/app-release.apk
//
//   node scripts/sign-android-apk.mjs --verify-only path/to/app.apk
//
// 只认 v2 签名块的证书：minSdk 26 的包必然有 v2；没有就直接失败，不猜。

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const isWin = process.platform === 'win32'

function fail(msg) {
  console.error(`[android-sign] ${msg}`)
  process.exit(1)
}

function runTool(cmd, args, opts) {
  // Node 20+ 在 Windows 上不能直接 spawn .bat/.cmd（EINVAL）。
  if (isWin && /\.(bat|cmd)$/i.test(cmd)) {
    return execFileSync('cmd.exe', ['/d', '/s', '/c', cmd, ...args], opts)
  }
  return execFileSync(cmd, args, opts)
}

function resolveApksigner() {
  if (process.env.CFPILOT_APKSIGNER) return process.env.CFPILOT_APKSIGNER
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT
  if (!sdk) fail('找不到 ANDROID_HOME / ANDROID_SDK_ROOT')
  const root = join(sdk, 'build-tools')
  if (!existsSync(root)) fail(`找不到 build-tools：${root}`)
  const versions = readdirSync(root)
    .filter((n) => /^\d+(\.\d+)*$/.test(n))
    .sort((a, b) => {
      const pa = a.split('.').map(Number)
      const pb = b.split('.').map(Number)
      for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const d = (pa[i] || 0) - (pb[i] || 0)
        if (d !== 0) return d
      }
      return 0
    })
  for (const v of versions.reverse()) {
    const p = join(root, v, isWin ? 'apksigner.bat' : 'apksigner')
    if (existsSync(p)) return p
  }
  fail(`build-tools 里没有 apksigner：${root}`)
}

// ---------- APK v2 签名块里的第一张证书 ----------
//
// 结构与 apksigner 的 v2 scheme 一致：
//   APK Signing Block = size + id-value pairs + size + 'APK Sig Block 42'
//   id 0x7109871a 的 value = signers（长度前缀的序列）
//   signer = signed data + signatures + public key
//   signed data = digests + certificates + additional attributes
function readU64(buf, off) {
  return Number(buf.readBigUInt64LE(off))
}

function readSeq(buf, off) {
  const len = buf.readUInt32LE(off)
  return [buf.subarray(off + 4, off + 4 + len), off + 4 + len]
}

function extractV2Cert(apk) {
  const buf = readFileSync(apk)
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) fail(`${apk}：找不到 ZIP EOCD`)
  const cdOff = buf.readUInt32LE(eocd + 16)
  const magic = 'APK Sig Block 42'
  const magicOff = cdOff - magic.length
  if (magicOff < 0 || buf.toString('latin1', magicOff, cdOff) !== magic) {
    fail(`${apk}：没有 APK Signing Block`)
  }
  const blockSize = readU64(buf, magicOff - 8)
  const blockStart = cdOff - blockSize - 8
  if (blockStart < 0) fail(`${apk}：APK Signing Block 越界`)
  let p = blockStart + 8
  while (p < magicOff - 8) {
    const len = readU64(buf, p); p += 8
    const id = buf.readUInt32LE(p); p += 4
    const value = buf.subarray(p, p + len - 4); p += len - 4
    if (id !== 0x7109871a) continue
    const [signers] = readSeq(value, 0)
    const [signer] = readSeq(signers, 0)
    const [signedData] = readSeq(signer, 0)
    const [, afterDigests] = readSeq(signedData, 0)
    const [certs] = readSeq(signedData, afterDigests)
    const [cert] = readSeq(certs, 0)
    return cert
  }
  fail(`${apk}：签名块里没有 v2 签名（0x7109871a）`)
}

function certSHA256(apk) {
  return createHash('sha256').update(extractV2Cert(apk)).digest('hex')
}

function normalizeFingerprint(s) {
  return String(s || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase()
}

function verify(apk) {
  const actual = normalizeFingerprint(certSHA256(apk))
  const expected = normalizeFingerprint(process.env.CFPILOT_ANDROID_CERT_SHA256)
  if (!expected) fail('缺少 CFPILOT_ANDROID_CERT_SHA256（期望的证书 SHA-256 指纹）')
  if (expected.length !== 64) fail(`CFPILOT_ANDROID_CERT_SHA256 长度不对：${expected.length}`)
  if (actual !== expected) {
    fail(`${apk} 签名证书不匹配：\n  实际 ${actual}\n  期望 ${expected}`)
  }
  return actual
}

function sign(apk) {
  const ks = process.env.CFPILOT_ANDROID_KEYSTORE
  if (!ks || !existsSync(ks)) fail(`找不到 keystore：${ks || '(未设置 CFPILOT_ANDROID_KEYSTORE)'}`)
  if (!process.env.CFPILOT_ANDROID_STORE_PASS) fail('缺少 CFPILOT_ANDROID_STORE_PASS')
  if (!process.env.CFPILOT_ANDROID_KEY_ALIAS) fail('缺少 CFPILOT_ANDROID_KEY_ALIAS')
  const apksigner = resolveApksigner()
  const tmp = `${apk}.signed`
  const args = [
    'sign',
    '--ks', ks,
    '--ks-key-alias', process.env.CFPILOT_ANDROID_KEY_ALIAS,
    '--ks-pass', 'env:CFPILOT_ANDROID_STORE_PASS',
    '--key-pass', 'env:CFPILOT_ANDROID_KEY_PASS',
    '--v4-signing-enabled', 'false',
    '--out', tmp,
    apk,
  ]
  try {
    runTool(apksigner, args, { stdio: 'inherit', env: process.env })
    renameSync(tmp, apk)
  } finally {
    rmSync(tmp, { force: true })
    rmSync(`${tmp}.idsig`, { force: true })
  }
  runTool(apksigner, ['verify', '--print-certs', apk], { stdio: 'inherit', env: process.env })
  return verify(apk)
}

const args = process.argv.slice(2)
const verifyOnly = args.includes('--verify-only')
const files = args.filter((a) => a !== '--verify-only')
if (files.length === 0) fail('用法：node scripts/sign-android-apk.mjs [--verify-only] <apk>...')

for (const apk of files) {
  if (!existsSync(apk)) fail(`APK 不存在：${apk}`)
  const sha = verifyOnly ? verify(apk) : sign(apk)
  console.log(`[android-sign] ✅ ${apk}`)
  console.log(`[android-sign] 证书 SHA-256：${sha}`)
}
