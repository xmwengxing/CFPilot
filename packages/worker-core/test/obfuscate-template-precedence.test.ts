/**
 * 脱敏脚本对「含三元插值的模板字符串」的改写必须保持优先级。
 *
 * 真机 bug：Clash YAML 的 `xhttp-opts.mode` 键丢失，生成器只输出了值。
 * 根因在 obfuscate.mjs 的 handleTemplate：把
 *   `      mode: ${a === 'x' ? 'x' : 'y'}`
 * 拆成 `"      mode: " + a === 'x' ? 'x' : 'y' + ""`，
 * 因 `+` 优先级高于 `===` / `?:`，条件恒假，且「mode: 」前缀被整个丢掉。
 *
 * 这组测试直接跑脱敏产物并**执行**，验证运行时值与源码逐字节一致。
 */
import { describe, expect, it } from 'vitest'
// @ts-expect-error 脱敏脚本是 .mjs，无类型声明；测试直接执行其产物
import { desensitizeControlPlane } from '../scripts/obfuscate.mjs'

/** 把一段 TS/JS 源码脱敏后执行，返回它 export 出来的 makeLine 函数。 */
async function desensitizedMakeLine(source: string): Promise<(...args: unknown[]) => string> {
  const out = await desensitizeControlPlane(source)
  // 产物顶部有 const __sfx=... 解码器；末尾是 export function makeLine。
  // 去掉 export 关键字后用 Function 构造，返回 makeLine。
  const body = out.replace(/export\s+function\s+makeLine/, 'function makeLine') + '\nreturn makeLine;'
  // eslint-disable-next-line no-new-func
  return new Function('atob', 'TextDecoder', body)(globalThis.atob, globalThis.TextDecoder)
}

describe('脱敏后模板插值的优先级', () => {
  it(`三元插值：'mode: ' 前缀与值都保留（两个分支）`, async () => {
    const src = `
export function makeLine(mode) {
  return \`      mode: \${mode === 'stream-one' ? 'stream-one' : 'packet-up'}\`
}
`
    const makeLine = await desensitizedMakeLine(src)
    // 用真实的 "mode: " 形态触发 YAML_LIKE 敏感匹配（脱敏必须发生）
    expect(makeLine('packet-up')).toBe('      mode: packet-up')
    expect(makeLine('stream-one')).toBe('      mode: stream-one')
    expect(makeLine('other')).toBe('      mode: packet-up')
  })

  it('普通插值与多段插值不受影响', async () => {
    const src = `
export function makeLine(host, port) {
  return \`    servername: \${host}\n    port: \${port}\`
}
`
    const makeLine = await desensitizedMakeLine(src)
    expect(makeLine('example.com', 443)).toBe('    servername: example.com\n    port: 443')
  })
})
