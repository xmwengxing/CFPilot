/**
 * XHTTP 上行模式切换测试（用户诉求：控制台里切换 packet-up / stream-one）。
 *
 * 覆盖三层配置 + 订阅生成：
 * - KV / 环境变量 / 默认值三层归一（config.ts）；
 * - 后端字段校验（config-validate.ts）；
 * - 分享链接与 Clash YAML 的 `mode` 随配置变化（sub-engine.ts），
 *   且非法值一律回落 packet-up（CF 上兼容性最强）。
 */
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_CONFIG,
  configFromEnv,
  mergeConfig,
  normalizeXhttpMode,
} from '../src/config'
import { validateConfigPatch } from '../src/config-validate'
import { renderBase64, renderClash, type RenderContext } from '../src/sub-engine'
import type { UserConfig } from '../src/types'

const nodes = [
  { ip: '1.2.3.4', port: 443, remark: '', colo: '', latency: 0, speed: 0, source: 'official' as const, country: '' },
]

function makeCtx(over: Partial<UserConfig>): RenderContext {
  const config = {
    ...DEFAULT_CONFIG,
    uuid: 'u-uuid',
    trojanPassword: 'tp',
    subVariants: 'vless-xhttp',
    enableXhttp: true,
    ...over,
  } as UserConfig
  return { nodes, config, domain: 'example.pages.dev', port: 443, ports: [443] } as RenderContext
}

describe('xhttpMode 配置三层', () => {
  it('默认 packet-up', () => {
    expect(DEFAULT_CONFIG.xhttpMode).toBe('packet-up')
    expect(normalizeXhttpMode('STREAM-ONE')).toBe('stream-one')
    expect(normalizeXhttpMode('nonsense')).toBe('packet-up')
  })

  it('环境变量 XHTTP_MODE 生效', () => {
    expect(configFromEnv({ XHTTP_MODE: 'stream-one' } as never).xhttpMode).toBe('stream-one')
  })

  it('KV 值生效，非法值归一为 packet-up', () => {
    expect(mergeConfig(DEFAULT_CONFIG, { xhttpMode: 'stream-one' }).xhttpMode).toBe('stream-one')
    expect(mergeConfig(DEFAULT_CONFIG, { xhttpMode: 'nope' as never }).xhttpMode).toBe('packet-up')
  })

  it('后端校验：只接受 packet-up / stream-one', () => {
    expect(validateConfigPatch({ xhttpMode: 'packet-up' })).toEqual([])
    expect(validateConfigPatch({ xhttpMode: 'stream-one' })).toEqual([])
    expect(validateConfigPatch({ xhttpMode: 'stream-up' }).length).toBeGreaterThan(0)
  })
})

describe('xhttpMode 影响订阅输出', () => {
  it('分享链接 mode 随配置切换', () => {
    const up = renderBase64(makeCtx({ xhttpMode: 'packet-up' }))
    const one = renderBase64(makeCtx({ xhttpMode: 'stream-one' }))
    const decode = (b: string) => Buffer.from(b, 'base64').toString('utf8')
    expect(decode(up)).toContain('mode=packet-up')
    expect(decode(one)).toContain('mode=stream-one')
  })

  it('Clash YAML 的 xhttp-opts.mode 随配置切换', () => {
    expect(renderClash(makeCtx({ xhttpMode: 'packet-up' }))).toContain('mode: packet-up')
    expect(renderClash(makeCtx({ xhttpMode: 'stream-one' }))).toContain('mode: stream-one')
  })
})
