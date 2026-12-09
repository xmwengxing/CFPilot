// CFPilot 品牌标识的唯一来源：几何、配色、SVG 输出与光栅化都在这里。
//
// ## 为什么把几何放在一个模块里
//
// 标识要同时出现在 SVG（界面内联、README）、PNG / ICO（托盘、exe、macOS、
// Android）里。如果两边各写一份坐标，改一处就会漂移成两个图案。
// 这里用**同一份形状描述**（圆弧、胶囊、三角、圆）同时产出 SVG 与像素，
// 形状用解析的有符号距离函数求覆盖率，所以不需要任何第三方图像库。
//
// ## 画法约定
//
// - 符号画在 256×256 的网格里，中心线 y = 128。
// - 变体：`normal`（≥48 px）、`small`（≤32 px 的光学加粗版）、
//   `mesh` / `meshSmall`（+mesh 版，在环上加两个对等节点）。
// - 配色按底色给：浅底用深青，深底用亮青，单色版所有形状同色。

import { TAGLINE_METRICS, TAGLINE_PATHS, WORDMARK_METRICS, WORDMARK_PATHS, tint } from './brand-wordmark.mjs'

export const GRID = 256

export const PALETTE = {
  navy: '#142D43',
  teal: '#12B7C7',
  tealDeep: '#0C8C99',
  tealDarker: '#0A7480',
  white: '#FFFFFF',
  tag: '#526777',
  tagOnDark: '#B6C8D2',
}

const ringOf = (cx, cy, r, w, theta) => ({ cx, cy, r, w, theta })
const shaftOf = (x0, x1, w) => ({ x0, x1, y: 128, w })
const headOf = (xb, xt, hh) => ({ xb, xt, hh })
const nodeOf = (angle, r) => ({ angle, r })

const VARIANTS = {
  normal: {
    ring: ringOf(120, 128, 96, 22, 38),
    dot: { cx: 55, r: 10 },
    shaft: shaftOf(83, 186, 16),
    head: headOf(186, 236, 27),
    nodes: [],
  },
  small: {
    ring: ringOf(120, 128, 92, 28, 45),
    dot: null,
    shaft: shaftOf(72, 180, 26),
    head: headOf(180, 238, 36),
    nodes: [],
  },
  mesh: {
    ring: ringOf(120, 128, 96, 22, 38),
    dot: { cx: 55, r: 10 },
    shaft: shaftOf(83, 186, 16),
    head: headOf(186, 236, 27),
    nodes: [nodeOf(130, 17), nodeOf(230, 17)],
  },
  meshSmall: {
    ring: ringOf(120, 128, 92, 28, 45),
    dot: null,
    shaft: shaftOf(72, 180, 26),
    head: headOf(180, 238, 36),
    nodes: [nodeOf(130, 21), nodeOf(230, 21)],
  },
}

/** 变体名 → 是否 +mesh 版 */
export const isMeshVariant = (variant) => variant.startsWith('mesh')

/** 小尺寸用加粗版，其余用标准版。 */
export const variantFor = (variant, size) => {
  const mesh = isMeshVariant(variant)
  if (size > 40) return mesh ? 'mesh' : 'normal'
  return mesh ? 'meshSmall' : 'small'
}

const polar = (cx, cy, r, deg) => {
  const a = (deg * Math.PI) / 180
  return [cx + r * Math.cos(a), cy + r * Math.sin(a)]
}

const round = (n) => Number(n.toFixed(2))

/**
 * 把变体展开成形状列表（按绘制顺序）。
 * colors: { ring, arrow, dot, node }
 */
export function symbolShapes(variant, colors) {
  const v = VARIANTS[variant]
  if (!v) throw new Error(`未知标识变体：${variant}`)
  const shapes = []
  const { ring } = v
  const [tx1, ty1] = polar(ring.cx, ring.cy, ring.r, -ring.theta)
  const [tx2, ty2] = polar(ring.cx, ring.cy, ring.r, ring.theta)
  shapes.push({ kind: 'arc', cx: ring.cx, cy: ring.cy, r: ring.r, w: ring.w, theta: ring.theta, t1: [tx1, ty1], t2: [tx2, ty2], color: colors.ring })
  for (const n of v.nodes) {
    const [nx, ny] = polar(ring.cx, ring.cy, ring.r, n.angle)
    shapes.push({ kind: 'circle', cx: nx, cy: ny, r: n.r, color: colors.node ?? colors.ring })
  }
  if (v.dot) shapes.push({ kind: 'circle', cx: v.dot.cx, cy: 128, r: v.dot.r, color: colors.dot ?? colors.ring })
  shapes.push({ kind: 'capsule', x0: v.shaft.x0, y0: v.shaft.y, x1: v.shaft.x1, y1: v.shaft.y, w: v.shaft.w, color: colors.arrow })
  const { head } = v
  shapes.push({ kind: 'tri', pts: [[head.xb, 128 - head.hh], [head.xt, 128], [head.xb, 128 + head.hh]], color: colors.arrow })
  return shapes
}

/** 形状的包围盒（网格单位）。 */
export function shapesBBox(shapes) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  const grow = (x, y) => {
    minX = Math.min(minX, x); maxX = Math.max(maxX, x)
    minY = Math.min(minY, y); maxY = Math.max(maxY, y)
  }
  for (const s of shapes) {
    if (s.kind === 'arc') {
      const outer = s.r + s.w / 2
      grow(s.cx - outer, s.cy - outer)
      grow(s.cx + outer, s.cy + outer)
      grow(s.t1[0] + s.w / 2, s.t1[1])
      grow(s.t2[0] + s.w / 2, s.t2[1])
    } else if (s.kind === 'capsule') {
      grow(Math.min(s.x0, s.x1) - s.w / 2, Math.min(s.y0, s.y1) - s.w / 2)
      grow(Math.max(s.x0, s.x1) + s.w / 2, Math.max(s.y0, s.y1) + s.w / 2)
    } else if (s.kind === 'tri') {
      for (const p of s.pts) grow(p[0], p[1])
    } else if (s.kind === 'circle') {
      grow(s.cx - s.r, s.cy - s.r)
      grow(s.cx + s.r, s.cy + s.r)
    }
  }
  return { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY }
}

/**
 * 把符号摆进画布：返回 { scale, tx, ty }，使符号包围盒居中于 (cx, cy) 且不超过 maxW × maxH。
 * canvas 单位与网格一致（默认 256）。
 */
export function fitSymbol(shapes, { cx = 128, cy = 128, maxW = 170, maxH = 160 } = {}) {
  const b = shapesBBox(shapes)
  const scale = Math.min(maxW / b.w, maxH / b.h)
  return {
    scale,
    tx: cx - scale * (b.minX + b.maxX) / 2,
    ty: cy - scale * (b.minY + b.maxY) / 2,
  }
}

// ---------------------------------------------------------------- SVG ----

function shapeToSvg(s) {
  if (s.kind === 'arc') {
    return `<path d="M${round(s.t1[0])} ${round(s.t1[1])} A${s.r} ${s.r} 0 1 0 ${round(s.t2[0])} ${round(s.t2[1])}" fill="none" stroke="${s.color}" stroke-width="${s.w}" stroke-linecap="round"/>`
  }
  if (s.kind === 'capsule') {
    return `<path d="M${round(s.x0)} ${round(s.y0)} L${round(s.x1)} ${round(s.y1)}" fill="none" stroke="${s.color}" stroke-width="${s.w}" stroke-linecap="round"/>`
  }
  if (s.kind === 'tri') {
    const d = s.pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${round(p[0])} ${round(p[1])}`).join(' ')
    return `<path d="${d} Z" fill="${s.color}"/>`
  }
  return `<circle cx="${round(s.cx)}" cy="${round(s.cy)}" r="${round(s.r)}" fill="${s.color}"/>`
}

/** 形状列表 → SVG 片段（不含 <svg> 外壳）。 */
export function shapesToSvgFragment(shapes, fit) {
  const t = fit ? ` transform="translate(${round(fit.tx)} ${round(fit.ty)}) scale(${round(fit.scale)})"` : ''
  return `<g${t}>${shapes.map(shapeToSvg).join('')}</g>`
}

/** 独立符号 SVG（透明底，256 网格）。 */
export function symbolSvg(variant, colors, { title, desc } = {}) {
  const shapes = symbolShapes(variant, colors)
  const head = `<title>${title ?? 'CFPilot'}</title>${desc ? `<desc>${desc}</desc>` : ''}`
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${GRID} ${GRID}" role="img">${head}${shapesToSvgFragment(shapes)}</svg>`
}

/** 圆角底板图标 SVG。 */
export function tileSvg(variant, colors, { bg, radius = 57, fit, title } = {}) {
  const shapes = symbolShapes(variant, colors)
  const f = fit ?? fitSymbol(shapes)
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${GRID} ${GRID}" role="img"><title>${title ?? 'CFPilot'}</title>` +
    `<rect width="${GRID}" height="${GRID}" rx="${radius}" fill="${bg}"/>${shapesToSvgFragment(shapes, f)}</svg>`
}

/**
 * 横排标志：符号 + 字标（可选副标）。
 *
 * 版式：符号高 = 1.6 × 大写高，符号与字标间距 = 0.5 × 大写高，
 * 符号纵向对齐大写高中线；副标缩放到与字标等宽，置于字标基线下方。
 * 画布按内容裁切，不留右侧空白。
 *
 * tone: { navy, teal, tag } —— 字标与副标的填充色。
 */
export function lockupSvg(variant, colors, tone, { withTagline = false, title, desc } = {}) {
  const shapes = symbolShapes(variant, colors)
  const b = shapesBBox(shapes)
  const { capTop, baseline, capHeight, x0: wmX0, x1: wmX1 } = WORDMARK_METRICS
  const capCenter = capTop + capHeight / 2
  const scale = (1.6 * capHeight) / b.h
  const symTx = -scale * b.minX
  const symTy = capCenter - scale * ((b.minY + b.maxY) / 2)
  const symW = scale * b.w
  const gap = 0.5 * capHeight
  const wmTx = symW + gap - wmX0
  const wmW = wmX1 - wmX0

  let extra = ''
  let bottom = Math.max(symTy + scale * b.maxY, baseline)
  if (withTagline) {
    const tScale = wmW / (TAGLINE_METRICS.x1 - TAGLINE_METRICS.x0)
    const tagBaseline = baseline + 0.39 * capHeight
    const tagTop = tagBaseline - tScale * TAGLINE_METRICS.capHeight
    extra = `<g transform="translate(${round(wmTx)} ${round(tagBaseline)}) scale(${round(tScale)}) translate(${round(-TAGLINE_METRICS.x0)} ${-TAGLINE_METRICS.baseline})">${tint(TAGLINE_PATHS, tone)}</g>`
    bottom = Math.max(bottom, tagBaseline)
  }

  const pad = 8
  const top = Math.min(symTy + scale * b.minY, capTop)
  const vbX = -pad
  const vbY = top - pad
  const vbW = wmTx + wmX1 + 2 * pad
  const vbH = bottom - top + 2 * pad
  const head = `<title>${title ?? 'CFPilot'}</title>${desc ? `<desc>${desc}</desc>` : ''}`
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${round(vbX)} ${round(vbY)} ${round(vbW)} ${round(vbH)}" role="img">${head}` +
    `<g transform="translate(${round(symTx)} ${round(symTy)}) scale(${round(scale)})">${shapes.map(shapeToSvg).join('')}</g>` +
    `<g transform="translate(${round(wmTx)} 0)">${tint(WORDMARK_PATHS, tone)}</g>${extra}</svg>`
}

/** 界面内联用的紧凑片段（无 title / desc，带 aria-hidden）。 */
export function inlineMarkSvg(variant, colors, size = 34) {
  const shapes = symbolShapes(variant, colors)
  return `<svg class="brand-mark" viewBox="0 0 ${GRID} ${GRID}" width="${size}" height="${size}" aria-hidden="true">${shapesToSvgFragment(shapes)}</svg>`
}

// ------------------------------------------------------------- 光栅化 ----

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v)

function sdSegment(px, py, ax, ay, bx, by) {
  const ex = bx - ax, ey = by - ay
  const wx = px - ax, wy = py - ay
  const len2 = ex * ex + ey * ey
  const t = len2 === 0 ? 0 : clamp01((wx * ex + wy * ey) / len2)
  return Math.hypot(wx - ex * t, wy - ey * t)
}

function sdArc(s, px, py) {
  const dx = px - s.cx, dy = py - s.cy
  const d = Math.hypot(dx, dy)
  let ang = (Math.atan2(dy, dx) * 180) / Math.PI
  if (ang < 0) ang += 360
  if (ang >= s.theta && ang <= 360 - s.theta) return Math.abs(d - s.r) - s.w / 2
  return Math.min(
    Math.hypot(px - s.t1[0], py - s.t1[1]),
    Math.hypot(px - s.t2[0], py - s.t2[1]),
  ) - s.w / 2
}

function sdTriangle(s, px, py) {
  const [a, b, c] = s.pts
  const d = Math.min(
    sdSegment(px, py, a[0], a[1], b[0], b[1]),
    sdSegment(px, py, b[0], b[1], c[0], c[1]),
    sdSegment(px, py, c[0], c[1], a[0], a[1]),
  )
  const cross = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])
  const s1 = cross(a, b, [px, py]), s2 = cross(b, c, [px, py]), s3 = cross(c, a, [px, py])
  const inside = (s1 >= 0 && s2 >= 0 && s3 >= 0) || (s1 <= 0 && s2 <= 0 && s3 <= 0)
  return inside ? -d : d
}

function sdShape(s, px, py) {
  if (s.kind === 'arc') return sdArc(s, px, py)
  if (s.kind === 'capsule') return sdSegment(px, py, s.x0, s.y0, s.x1, s.y1) - s.w / 2
  if (s.kind === 'tri') return sdTriangle(s, px, py)
  return Math.hypot(px - s.cx, py - s.cy) - s.r
}

function sdRoundRect(px, py, hw, hh, r) {
  const qx = Math.abs(px) - hw + r, qy = Math.abs(py) - hh + r
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r
}

function parseHex(hex) {
  const h = hex.replace('#', '')
  return [parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255]
}

/**
 * 渲染一张 RGBA 位图（Uint8Array，长度 size*size*4）。
 *
 * opts:
 *   variant  变体名（normal / small / mesh / meshSmall）
 *   colors   { ring, arrow, dot, node }
 *   bg       底板颜色；不给则透明底
 *   radius   底板圆角（网格单位）
 *   canvas   画布边长（网格单位，默认 256；自适应图标前景用 108）
 *   fit      { cx, cy, maxW, maxH }（画布单位），缺省按画布居中
 */
export function renderMark({ size, variant, colors, bg = null, radius = 57, canvas = GRID, fit = null }) {
  const shapes = symbolShapes(variant, colors)
  const f = fitSymbol(shapes, fit ?? { cx: canvas / 2, cy: canvas / 2, maxW: canvas * 0.66, maxH: canvas * 0.62 })
  const unit = size / canvas // 每网格单位多少像素
  const out = new Uint8Array(size * size * 4)
  const shapeColors = shapes.map((s) => parseHex(s.color))
  const bgColor = bg ? parseHex(bg) : null
  const half = canvas / 2

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const cx = (x + 0.5) / unit
      const cy = (y + 0.5) / unit
      let r = 0, g = 0, b = 0, a = 0

      if (bgColor) {
        const cov = clamp01(0.5 - sdRoundRect(cx - half, cy - half, half, half, radius) * unit)
        if (cov > 0) { r = bgColor[0]; g = bgColor[1]; b = bgColor[2]; a = cov }
      }

      const gx = (cx - f.tx) / f.scale
      const gy = (cy - f.ty) / f.scale
      const pxPerUnit = unit * f.scale
      for (let i = 0; i < shapes.length; i++) {
        const cov = clamp01(0.5 - sdShape(shapes[i], gx, gy) * pxPerUnit)
        if (cov <= 0) continue
        const c = shapeColors[i]
        const na = cov + a * (1 - cov)
        if (na <= 0) continue
        r = (c[0] * cov + r * a * (1 - cov)) / na
        g = (c[1] * cov + g * a * (1 - cov)) / na
        b = (c[2] * cov + b * a * (1 - cov)) / na
        a = na
      }

      const o = (y * size + x) * 4
      out[o] = Math.round(clamp01(r) * 255)
      out[o + 1] = Math.round(clamp01(g) * 255)
      out[o + 2] = Math.round(clamp01(b) * 255)
      out[o + 3] = Math.round(clamp01(a) * 255)
    }
  }
  return out
}

// ------------------------------------------------------------- 配色集 ----

/** 浅底：藏青环 + 深青箭头。 */
export const ON_LIGHT = { ring: PALETTE.navy, arrow: PALETTE.tealDeep, dot: PALETTE.navy, node: PALETTE.tealDeep }
/** 深底：白环 + 亮青箭头。 */
export const ON_DARK = { ring: PALETTE.white, arrow: PALETTE.teal, dot: PALETTE.white, node: PALETTE.teal }
/** 青底板（+mesh）：白环 + 藏青箭头与节点。 */
export const ON_TEAL = { ring: PALETTE.white, arrow: PALETTE.navy, dot: PALETTE.white, node: PALETTE.navy }
/** 单色。 */
export const mono = (color) => ({ ring: color, arrow: color, dot: color, node: color })
