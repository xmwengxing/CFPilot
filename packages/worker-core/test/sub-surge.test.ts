import { describe, expect, it } from 'vitest'
import { renderSubscription, renderSurge, type RenderContext } from '../src/sub-engine'
import { DEFAULT_CONFIG } from '../src/config'
import type { NodeEntry, UserConfig } from '../src/types'

function node(overrides: Partial<NodeEntry> = {}): NodeEntry {
  return {
    ip: '1.2.3.4',
    port: 443,
    remark: 'HKG',
    colo: 'HKG',
    latency: 30,
    speed: 10,
    source: 'local',
    ...overrides,
  }
}

function makeCtx(opts: {
  config?: Partial<UserConfig>
  nodes?: NodeEntry[]
  ports?: number[]
} = {}): RenderContext {
  return {
    nodes: opts.nodes ?? [node()],
    config: {
      ...DEFAULT_CONFIG,
      uuid: '11111111-2222-3333-4444-555555555555',
      trojanPassword: 'trojan-secret',
      subVariants: 'vless-ws',
      ...opts.config,
    },
    domain: 'w-test.example.com',
    port: 443,
    ports: opts.ports ?? [443],
    protocol: 'vless',
    transport: 'ws',
  }
}

describe('Surge profile 渲染', () => {
  it('输出完整 profile 与 VLESS-WS 参数', () => {
    const result = renderSubscription('surge', makeCtx())
    expect(result.contentType).toBe('text/plain; charset=utf-8')
    expect(result.body).toContain('[General]')
    expect(result.body).toContain('[Proxy]')
    expect(result.body).toContain('[Proxy Group]')
    expect(result.body).toContain('[Rule]')
    expect(result.body).toContain('FINAL,CFPilot')
    expect(result.body).toContain('= vless, 1.2.3.4, 443, username=11111111-2222-3333-4444-555555555555')
    expect(result.body).toContain('ws=true')
    expect(result.body).toContain('ws-path=/vless')
    expect(result.body).toContain('tls=true')
    expect(result.body).toContain('sni=w-test.example.com')
    expect(result.body).toContain('ws-headers=Host:w-test.example.com')
  })

  it('同时勾选 Trojan 时生成 Trojan-WS 行', () => {
    const body = renderSurge(makeCtx({ config: { subVariants: 'vless-ws,trojan' } }))
    const trojan = body.split('\n').find((line) => line.includes('= trojan,')) ?? ''
    expect(trojan).toContain('password=trojan-secret')
    expect(trojan).toContain('ws=true')
    expect(trojan).toContain('ws-path=/trojan')
    expect(trojan).toContain('sni=w-test.example.com')
    expect(trojan).not.toContain('tls=true')
  })

  it('只勾选 XHTTP 时回落到 WS，不生成 xhttp 参数', () => {
    const body = renderSurge(makeCtx({ config: { subVariants: 'vless-xhttp' } }))
    expect(body).toContain('= vless,')
    expect(body).not.toContain('xhttp')
  })

  it('节点名里的注释/分隔符被清洗，避免截断声明', () => {
    const body = renderSurge(makeCtx({ nodes: [node({ remark: 'A,B=C#D;E//F', colo: '' })] }))
    expect(body).toContain('A B C D E F 1 WS = vless,')
    expect(body).not.toContain('#')
  })

  it('IPv6 节点不带方括号，Surge 校验器才认', () => {
    const body = renderSurge(makeCtx({ nodes: [node({ ip: '2606:4700::1' })] }))
    expect(body).toContain('= vless, 2606:4700::1, 443,')
    expect(body).not.toContain('[2606:4700::1]')
  })

  it('多端口展开时节点名带端口后缀', () => {
    const body = renderSurge(makeCtx({ ports: [443, 2053] }))
    expect(body).toContain('1:443 WS = vless, 1.2.3.4, 443,')
    expect(body).toContain('1:2053 WS = vless, 1.2.3.4, 2053,')
  })

  it('没有节点时给出可用的 DIRECT 兜底，profile 仍能解析', () => {
    const body = renderSurge(makeCtx({ nodes: [] }))
    expect(body).toContain('CFPilot = select, DIRECT')
    expect(body).toContain('FINAL,CFPilot')
  })
})
