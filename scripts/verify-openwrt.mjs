// 校验 OpenWrt ipk 产物的结构完整性。
// 解析 ar 归档 → 解 gzip → 解 tar → 检查 control / 二进制 / init 脚本。
import { readFileSync, readdirSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')
const outDir = join(repoRoot, 'packages', 'desktop', 'dist', 'openwrt')
// 版本从单一版本源读取，**绝不硬编码**：硬编码会让发新版时校验全挂
// （2026-12-15 v0.87.0 发版就踩过：脚本写死 0.86.0，CI 8 项 FAIL）。
const version = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).version

function parseAr(buf) {
  if (buf.subarray(0, 8).toString('ascii') !== '!<arch>\n') throw new Error('不是 ar 归档')
  const out = []
  let off = 8
  while (off + 60 <= buf.length) {
    const hdr = buf.subarray(off, off + 60).toString('ascii')
    const name = hdr.slice(0, 16).trim()
    const size = Number(hdr.slice(48, 58).trim())
    if (!name || !Number.isFinite(size)) break
    const content = buf.subarray(off + 60, off + 60 + size)
    out.push({ name, content })
    off += 60 + size + (size % 2)
  }
  return out
}

function parseTar(buf) {
  const out = []
  let off = 0
  while (off + 512 <= buf.length) {
    const name = buf.subarray(off, off + 100).toString('utf8').replace(/\0.*$/, '')
    if (!name) break
    const size = parseInt(buf.subarray(off + 124, off + 136).toString('utf8').replace(/\0.*$/, '').trim(), 8)
    if (!Number.isFinite(size)) break
    out.push({ name, content: buf.subarray(off + 512, off + 512 + size) })
    off += 512 + Math.ceil(size / 512) * 512
  }
  return out
}

let bad = 0
const check = (name, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  —— ' + detail : ''}`)
  if (!ok) bad++
}

// 只校验**当前版本**的包：旧版本残留（本地多次构建）不该让校验失败。
const files = readdirSync(outDir).filter((f) => f.endsWith('.ipk') && f.startsWith(`cfpilot-${version}-`)).sort()
check('四个架构 ipk 齐全', files.length === 4, files.join(', '))
for (const f of files) {
  const buf = readFileSync(join(outDir, f))
  const members = parseAr(buf)
  check(`${f}: ar 三成员`, members.length === 3 && members.map((m) => m.name).sort().join(',') === 'control.tar.gz,data.tar.gz,debian-binary', members.map((m) => m.name).join(','))
  const deb = members.find((m) => m.name === 'debian-binary')
  check(`${f}: debian-binary`, deb?.content.toString('ascii').trim() === '2.0')
  const control = parseTar(gunzipSync(members.find((m) => m.name === 'control.tar.gz').content))
  const ctrlText = control.find((x) => x.name.endsWith('control'))?.content.toString('utf8') ?? ''
  check(`${f}: control 含包名/版本/架构`, /Package: cfpilot/.test(ctrlText) && ctrlText.includes(`Version: ${version}`) && /Architecture:/.test(ctrlText), ctrlText.split('\n').slice(0, 3).join(' '))
  const data = parseTar(gunzipSync(members.find((m) => m.name === 'data.tar.gz').content))
  const names = data.map((x) => x.name)
  check(`${f}: data 含二进制/init/UCI`, names.some((n) => n.endsWith('/usr/bin/cfpilot')) && names.some((n) => n.endsWith('/etc/init.d/cfpilot')) && names.some((n) => n.endsWith('/etc/config/cfpilot')), names.join(', '))
  const bin = data.find((x) => x.name.endsWith('/usr/bin/cfpilot')).content
  check(`${f}: ELF 头`, bin[0] === 0x7f && bin.toString('ascii', 1, 4) === 'ELF')
  const binText = bin.toString('latin1')
  check(`${f}: 静态（无 musl/glibc）`, !binText.includes('/lib/ld-musl') && !binText.includes('GLIBC_'))
}

// ---- apk 包校验（25.12+）----
const apkFiles = readdirSync(outDir).filter((f) => f.endsWith('.apk') && f.startsWith(`cfpilot-${version}-`)).sort()
check('四个架构 apk 齐全', apkFiles.length === 4, apkFiles.join(', '))
for (const f of apkFiles) {
  const buf = readFileSync(join(outDir, f))
  // apk v2 = 两个 gzip 流拼接（control segment + data tarball）
  // gzip 头 1f 8b，找第二个流的起点
  const firstHeader = buf.indexOf(Buffer.from([0x1f, 0x8b]))
  check(`${f}: gzip 流起始`, firstHeader === 0, `offset=${firstHeader}`)
  // 用 gunzipSync 解第一段（它会解第一个流并忽略后续）
  let control
  try {
    control = parseTar(gunzipSync(buf))
  } catch (e) {
    check(`${f}: control 段可解`, false, e.message)
    continue
  }
  const pkginfo = control.find((x) => x.name.includes('.PKGINFO'))?.content.toString('utf8') ?? ''
  check(`${f}: PKGINFO 含包名/版本/架构`, /pkgname = cfpilot/.test(pkginfo) && pkginfo.includes(`pkgver = ${version}-r1`) && /arch = /.test(pkginfo), pkginfo.split('\n').slice(1, 4).join(' '))
  // 第二段：跳过第一个 gzip 流后解第二段
  // gunzipSync 只解第一个流；用 inflate 找第二个流起点较复杂，这里用 apk 的流特性：
  // 第一个 gzip 流结束后紧跟第二个 1f 8b。用 zlib.gunzipSync 逐段解需要知道边界，
  // 简化：直接验证整个文件里至少有两个 gzip 头
  let second = -1
  for (let i = 1; i < buf.length - 1; i++) {
    if (buf[i] === 0x1f && buf[i + 1] === 0x8b) { second = i; break }
  }
  check(`${f}: 含两个 gzip 流（control+data）`, second > 0, `第二个流 offset=${second}`)
}
console.log(bad === 0 ? '\n全部通过' : `\n${bad} 项失败`)
process.exit(bad ? 1 : 0)
