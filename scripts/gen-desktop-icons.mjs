// 生成 CFPilot 的品牌资源：SVG 标识 + 桌面 / macOS / Android 图标 + 托盘图标字节。
//
// ## 为什么需要这个脚本
//
// Go 编译出的 exe **默认没有图标**（Windows 显示成一张白纸），
// 而托盘图标也必须是**真实**的 PNG —— 手写假字节会让
// systray 的 LoadImage 失败，整个程序静默退出（实测踩过）。
//
// 图标全部从 `scripts/brand.mjs` 的几何**解析光栅化**（有符号距离 → 覆盖率），
// 不引入任何图像库：改一处几何，SVG 与所有平台的位图一起变。
//
// 产物：
//   - assets/brand/*.svg                      标识源文件（界面内联 / README 用）
//   - packages/desktop/build/tray-{16,32}.png 托盘图标
//   - packages/desktop/build/app.ico          Windows exe / 托盘（7 个尺寸）
//   - packages/desktop/build/app-mesh.ico     +mesh 版同上
//   - packages/desktop/build/AppIcon.iconset/ macOS iconset（打包时 iconutil 转 .icns）
//   - packages/desktop/internal/tray/icon.go      普通版托盘字节（!mesh）
//   - packages/desktop/internal/tray/icon_mesh.go +mesh 版托盘字节（mesh）
//   - packages/android*/app/src/main/res/     启动图标（传统 + 自适应 + 单色层）
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync, crc32 } from 'node:zlib'
import {
  GRID,
  ON_DARK,
  ON_LIGHT,
  ON_TEAL,
  PALETTE,
  lockupSvg,
  mono,
  renderMark,
  symbolSvg,
  tileSvg,
  variantFor,
} from './brand.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')
const outDir = join(repoRoot, 'packages', 'desktop', 'build')
const brandDir = join(repoRoot, 'assets', 'brand')

mkdirSync(outDir, { recursive: true })
mkdirSync(brandDir, { recursive: true })

// ---- PNG 编码 ----

/** 组装一个 PNG 数据块 */
function chunk(type, payload) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(payload.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), payload])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body) >>> 0)
  return Buffer.concat([len, body, crc])
}

/** RGBA 像素 → PNG */
function encodePng(size, rgba) {
  const rows = []
  for (let y = 0; y < size; y++) {
    // PNG 每行前加 filter 字节（0 = None）
    rows.push(Buffer.concat([Buffer.from([0]), Buffer.from(rgba.buffer, y * size * 4, size * 4)]))
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // color type: RGBA
  ihdr[10] = 0 // compression
  ihdr[11] = 0 // filter
  ihdr[12] = 0 // interlace
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.concat(rows), { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

// ---- ICO 编码（内嵌 PNG，Windows Vista+ 支持）----

function encodeIco(pngs) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0) // reserved
  header.writeUInt16LE(1, 2) // type = icon
  header.writeUInt16LE(pngs.length, 4)

  let offset = 6 + 16 * pngs.length
  const entries = []
  for (const p of pngs) {
    const e = Buffer.alloc(16)
    e[0] = p.size >= 256 ? 0 : p.size // width（256 记作 0）
    e[1] = p.size >= 256 ? 0 : p.size // height
    e[2] = 0 // palette
    e[3] = 0 // reserved
    e.writeUInt16LE(1, 4) // planes
    e.writeUInt16LE(32, 6) // bit count
    e.writeUInt32LE(p.data.length, 8)
    e.writeUInt32LE(offset, 12)
    offset += p.data.length
    entries.push(e)
  }
  return Buffer.concat([header, ...entries, ...pngs.map((p) => p.data)])
}

// ---- 渲染 ----

/** 变体 → 底板与前景配色。 */
const TILE = {
  normal: { bg: PALETTE.navy, colors: ON_DARK },
  mesh: { bg: PALETTE.tealDeep, colors: ON_TEAL },
}

/** 圆角底板图标（exe / 启动器 / 传统 Android 图标）。 */
function renderTilePng(size, variant) {
  const { bg, colors } = TILE[variant]
  return encodePng(size, renderMark({ size, variant: variantFor(variant, size), colors, bg, radius: 57 }))
}

/** 自适应图标前景 / 单色层：108dp 画布，符号收在中央 60dp 安全区内。 */
function renderAdaptivePng(size, variant, colors) {
  return encodePng(
    size,
    renderMark({
      size,
      variant: variantFor(variant, 96),
      colors,
      canvas: 108,
      fit: { cx: 54, cy: 54, maxW: 60, maxH: 60 },
    }),
  )
}

// ---- SVG 标识源文件 ----

const svgFiles = [
  ['cfpilot-symbol.svg', symbolSvg('normal', ON_LIGHT, { title: 'CFPilot', desc: '开口 C 形边缘网关与一条出站路由。' })],
  ['cfpilot-symbol-mesh.svg', symbolSvg('mesh', ON_LIGHT, { title: 'CFPilot +mesh', desc: '在网关环上加两个对等节点。' })],
  ['cfpilot-symbol-dark.svg', symbolSvg('normal', ON_DARK, { title: 'CFPilot', desc: '深底用符号。' })],
  ['cfpilot-symbol-mesh-dark.svg', symbolSvg('mesh', ON_DARK, { title: 'CFPilot +mesh', desc: '深底用 +mesh 符号。' })],
  ['cfpilot-symbol-mono.svg', symbolSvg('normal', mono(PALETTE.navy), { title: 'CFPilot', desc: '单色符号。' })],
  ['cfpilot-icon.svg', tileSvg('normal', ON_DARK, { bg: PALETTE.navy, title: 'CFPilot' })],
  ['cfpilot-icon-mesh.svg', tileSvg('mesh', ON_TEAL, { bg: PALETTE.tealDeep, title: 'CFPilot +mesh' })],
  ['cfpilot-icon-mono.svg', tileSvg('normal', mono(PALETTE.white), { bg: PALETTE.navy, title: 'CFPilot' })],
  [
    'cfpilot-lockup.svg',
    lockupSvg('normal', ON_LIGHT, { navy: PALETTE.navy, teal: PALETTE.tealDeep, tag: PALETTE.tag }, {
      title: 'CFPilot',
      desc: 'CFPilot 横排标志（浅底）。',
    }),
  ],
  [
    'cfpilot-lockup-tagline.svg',
    lockupSvg('normal', ON_LIGHT, { navy: PALETTE.navy, teal: PALETTE.tealDeep, tag: PALETTE.tag }, {
      withTagline: true,
      title: 'CFPilot — Edge Connectivity Platform',
    }),
  ],
  [
    'cfpilot-lockup-dark.svg',
    lockupSvg('normal', ON_DARK, { navy: PALETTE.white, teal: PALETTE.teal, tag: PALETTE.tagOnDark }, {
      title: 'CFPilot',
      desc: 'CFPilot 横排标志（深底）。',
    }),
  ],
  [
    'cfpilot-lockup-mesh.svg',
    lockupSvg('mesh', ON_LIGHT, { navy: PALETTE.navy, teal: PALETTE.tealDeep, tag: PALETTE.tag }, {
      title: 'CFPilot +mesh',
      desc: 'CFPilot +mesh 横排标志（浅底）。',
    }),
  ],
]
for (const [name, svg] of svgFiles) {
  writeFileSync(join(brandDir, name), `<?xml version="1.0" encoding="UTF-8"?>\n${svg}\n`, 'utf8')
}
console.log(`[brand] assets/brand/  ${svgFiles.length} 个 SVG`)

// ---- 桌面图标（普通版 + +mesh） ----

const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256]

function buildDesktopIcons(variant) {
  const suffix = variant === 'mesh' ? '-mesh' : ''
  const tray16 = renderTilePng(16, variant)
  const tray32 = renderTilePng(32, variant)
  const ico = encodeIco(ICO_SIZES.map((s) => ({ size: s, data: renderTilePng(s, variant) })))
  writeFileSync(join(outDir, `tray${suffix}-16.png`), tray16)
  writeFileSync(join(outDir, `tray${suffix}-32.png`), tray32)
  writeFileSync(join(outDir, `app${suffix}.ico`), ico)
  console.log(`[brand] tray${suffix}-16.png ${tray16.length} 字节 · tray${suffix}-32.png ${tray32.length} 字节 · app${suffix}.ico ${ico.length} 字节`)
  return { tray16, tray32, ico }
}

const normalIcons = buildDesktopIcons('normal')
const meshIcons = buildDesktopIcons('mesh')

// ---- macOS iconset ----
//
// macOS 要的是 .icns，而 .icns 的标准生成路径是 iconutil，它的输入是
// 一个**文件名写死**的 iconset 目录（icon_16x16@2x.png 这种）。
// 所以这里只铺好 PNG，转 icns 放到打包脚本里做 ——
// 转换只能在 macOS 上跑，不能摆在通用图标脚本里。
const iconsetDir = join(outDir, 'AppIcon.iconset')
rmSync(iconsetDir, { recursive: true, force: true })
mkdirSync(iconsetDir, { recursive: true })
for (const [name, size] of [
  ['icon_16x16.png', 16],
  ['icon_16x16@2x.png', 32],
  ['icon_32x32.png', 32],
  ['icon_32x32@2x.png', 64],
  ['icon_128x128.png', 128],
  ['icon_128x128@2x.png', 256],
  ['icon_256x256.png', 256],
  ['icon_256x256@2x.png', 512],
  ['icon_512x512.png', 512],
  ['icon_512x512@2x.png', 1024],
]) {
  writeFileSync(join(iconsetDir, name), renderTilePng(size, 'normal'))
}
console.log('[brand] AppIcon.iconset/  10 个尺寸（打包时转 AppIcon.icns）')

// ---- Android 启动图标 ----
//
// 传统图标（mipmap-<density>/ic_launcher.png）+ 自适应图标（前景 / 背景 / 单色层）。
// 自适应前景按 108dp 画布出图，符号收在中央 60dp 的安全区里，圆形 / 水滴 / 方形
// 蒙版都不会切到图案。
const ANDROID_LEGACY = [
  ['mdpi', 48],
  ['hdpi', 72],
  ['xhdpi', 96],
  ['xxhdpi', 144],
  ['xxxhdpi', 192],
]
const ANDROID_ADAPTIVE = [
  ['mdpi', 108],
  ['hdpi', 162],
  ['xhdpi', 216],
  ['xxhdpi', 324],
  ['xxxhdpi', 432],
]

function buildAndroidIcons(pkgDir, variant) {
  const resDir = join(pkgDir, 'app', 'src', 'main', 'res')
  const { bg, colors } = TILE[variant]
  for (const [density, size] of ANDROID_LEGACY) {
    const dir = join(resDir, `mipmap-${density}`)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'ic_launcher.png'), renderTilePng(size, variant))
  }
  for (const [density, size] of ANDROID_ADAPTIVE) {
    const dir = join(resDir, `mipmap-${density}`)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'ic_launcher_foreground.png'), renderAdaptivePng(size, variant, colors))
    writeFileSync(join(dir, 'ic_launcher_monochrome.png'), renderAdaptivePng(size, variant, mono(PALETTE.white)))
  }
  const anydpi = join(resDir, 'mipmap-anydpi-v26')
  mkdirSync(anydpi, { recursive: true })
  writeFileSync(
    join(anydpi, 'ic_launcher.xml'),
    `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@color/ic_launcher_background" />
    <foreground android:drawable="@mipmap/ic_launcher_foreground" />
    <monochrome android:drawable="@mipmap/ic_launcher_monochrome" />
</adaptive-icon>
`,
    'utf8',
  )
  const valuesDir = join(resDir, 'values')
  mkdirSync(valuesDir, { recursive: true })
  writeFileSync(
    join(valuesDir, 'colors.xml'),
    `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <!-- 自适应图标底板色；由 scripts/gen-desktop-icons.mjs 生成，不要手改。 -->
    <color name="ic_launcher_background">${bg}</color>
</resources>
`,
    'utf8',
  )
  const rel = pkgDir.replace(repoRoot, '').replace(/^[\\/]/, '').replace(/\\/g, '/')
  console.log(`[brand] ${rel}/app/src/main/res  传统 5 密度 + 自适应前景 / 单色 5 密度`)
}

buildAndroidIcons(join(repoRoot, 'packages', 'android'), 'normal')
buildAndroidIcons(join(repoRoot, 'packages', 'android-mesh'), 'mesh')

// ---- 内嵌进 Go 代码 ----

function toGoBytes(name, buf, comment) {
  const lines = []
  if (comment) lines.push(comment)
  lines.push(`var ${name} = []byte{`)
  for (let i = 0; i < buf.length; i += 12) {
    const part = buf.subarray(i, i + 12)
    lines.push('\t' + Array.from(part, (b) => '0x' + b.toString(16).toUpperCase().padStart(2, '0')).join(', ') + ',')
  }
  lines.push('}')
  return lines.join('\n')
}

function iconGoSource(buildTag, icons) {
  const tag = buildTag ? `//go:build ${buildTag}\n\n` : ''
  const label = buildTag === 'mesh' ? '+mesh 版' : '普通版'
  return `${tag}package tray

// 托盘图标资源（多格式）—— ${label}。
//
// ## ⚠️ Windows 必须用 ICO，不能用 PNG（2026-10-26 最终结论）
//
// systray 的源码注释写得很明确：
//
//     // iconBytes should be the content of .ico for windows and
//     // .ico/.jpg/.png for other platforms.
//
// Windows 实现走 \`LoadImage(hInstance, path, IMAGE_ICON, 0, 0, LR_LOADFROMFILE|LR_DEFAULTSIZE)\`，
// 只认 ICO。喂 PNG **不会报错**，但句柄不可用，
// 托盘上就是一个**完全透明的占位** —— 看得见位置、点得到菜单、没有图案。
//
// 因此三种格式都内嵌，由 icon_platform.go 按 GOOS 选用：
//   Windows        → iconICO（多尺寸 ICO）
//   Linux / macOS  → iconPNG32
//
// 本文件由 scripts/gen-desktop-icons.mjs 生成，**不要手改**。

${toGoBytes('iconICO', icons.ico, '// iconICO 是多尺寸 ICO（16/24/32/48/64/128/256）。Windows 托盘与 exe 都用它。')}

${toGoBytes('iconPNG16', icons.tray16, '// iconPNG16 是 16×16 PNG（Linux / macOS 备用）。')}

${toGoBytes('iconPNG32', icons.tray32, '// iconPNG32 是 32×32 PNG（Linux / macOS 主用）。')}
`
}

writeFileSync(join(repoRoot, 'packages', 'desktop', 'internal', 'tray', 'icon.go'), iconGoSource('!mesh', normalIcons), 'utf8')
writeFileSync(join(repoRoot, 'packages', 'desktop', 'internal', 'tray', 'icon_mesh.go'), iconGoSource('mesh', meshIcons), 'utf8')
console.log('[brand] internal/tray/icon.go（!mesh）· icon_mesh.go（mesh）已更新')
console.log(`[brand] 网格 ${GRID}，品牌色 藏青 ${PALETTE.navy} / 青 ${PALETTE.teal} / 深青 ${PALETTE.tealDeep}`)
