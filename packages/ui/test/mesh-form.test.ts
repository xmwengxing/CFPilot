import { describe, expect, it } from 'vitest'
import { meshInviteFormValues, meshProfileFormValues } from '../src/mesh-form'

describe('恢复组网档案', () => {
  it('打洞开关与反向存储的 disablePunch 一致', () => {
    expect(meshProfileFormValues({ disablePunch: false }).meshEnablePunch).toBe(true)
    expect(meshProfileFormValues({ disablePunch: true }).meshEnablePunch).toBe(false)
    expect(meshProfileFormValues({}).meshEnablePunch).toBe(true)
    expect(meshProfileFormValues({ enableDegrade: false }).meshEnableDegrade).toBe(false)
  })

  it('切换到缺少可选项的旧档案时清空上一档案的表单值', () => {
    expect(meshProfileFormValues({ networkName: 'home' })).toMatchObject({
      meshNetwork: 'home',
      meshRelayDomain: '',
      meshRelayRoom: '',
      meshRelayConnectIp: '',
      meshRelayServerAddr: '',
      meshMonitorToken: '',
      meshInviteInput: '',
    })
  })

  it('从后端 relayServers 数组恢复服务器中继输入框', () => {
    expect(meshProfileFormValues({
      networkName: 'home',
      relayServers: [{ nodeId: '0100000000000002', addr: '203.0.113.10:51830', token: 'secret', blind: true }],
    })).toMatchObject({
      meshRelayServerId: '0100000000000002',
      meshRelayServerAddr: '203.0.113.10:51830',
      meshRelayServerToken: 'secret',
      meshRelayServerMode: 'blind',
    })
  })
})

describe('应用组网邀请', () => {
  it('使用同一盲中继房间，在邀请省略可选字段时清除旧值', () => {
    expect(meshInviteFormValues({
      network: 'office',
      psk: 'test-key',
      suggestedIp: '10.97.0.2',
      relayDomain: 'relay.example.test',
      relayRoom: 'ab12cd34',
    })).toEqual({
      meshNetwork: 'office',
      meshPsk: 'test-key',
      meshVirtualIp: '10.97.0.2',
      meshRelayDomain: 'relay.example.test',
      meshRelayRoom: 'ab12cd34',
      meshRelayConnectIp: '',
      meshRelayServerId: '',
      meshRelayServerAddr: '',
      meshRelayServerToken: '',
      meshRelayServerMode: 'token',
      meshMonitorEndpoint: '',
      meshMonitorToken: '',
      meshMonitorInterval: '',
    })
  })

  it('自动带入发起方的专用中继（云服务器）', () => {
    expect(meshInviteFormValues({
      network: 'office',
      psk: 'test-key',
      relayServers: [{ nodeId: '0100000000000002', addr: '203.0.113.10:51830', token: 'secret', blind: false }],
    })).toMatchObject({
      meshRelayServerId: '0100000000000002',
      meshRelayServerAddr: '203.0.113.10:51830',
      meshRelayServerToken: 'secret',
      meshRelayServerMode: 'token',
    })
  })

  it('恢复上报间隔且保留加入方自己设置的设备名与打洞开关', () => {
    const values = meshInviteFormValues({ monitoringIntervalMs: 15000, monitorAlias: '对端设备' })
    expect(values.meshMonitorInterval).toBe('15')
    expect(values).not.toHaveProperty('meshMonitorAlias')
    expect(values).not.toHaveProperty('meshEnablePunch')
  })
})
