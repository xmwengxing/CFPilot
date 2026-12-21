/**
 * Pages 部署配置合并 —— 回归测试。
 *
 * 部署流程每次都会 PATCH 数据面 / 控制面的 `deployment_configs.production`，
 * 而 managed 变量里只有 UUID / WS_PATH 等固定项。若直接整体提交，
 * 用户手动加到项目上的 SOCKS5 / HTTP_PROXY / PROXY_MODE 等环境变量会在
 * 重新部署时被清掉，表现为「代理配置在重新部署后失效」。
 *
 * 这里钉住：既有环境变量与 KV 绑定必须保留，CFPilot 管理的键以本次值为准。
 */
import { describe, expect, it } from 'vitest'
import { mergePagesDeploymentConfig } from '../src/deploy/pages-deploy'

describe('mergePagesDeploymentConfig', () => {
  it('保留用户手动添加的环境变量，覆盖 CFPilot 管理的同名键', () => {
    const existing = {
      env_vars: {
        SOCKS5: { value: 'cfpilot:pass@203.0.113.9:32101' },
        PROXY_MODE: { value: 'only' },
        UUID: { value: 'old-uuid' },
      },
      kv_namespaces: { KV: { namespace_id: 'ns-1' }, EXTRA: { namespace_id: 'ns-extra' } },
      compatibility_date: '2026-01-01',
      compatibility_flags: ['nodejs_compat'],
    }
    const managed = {
      env_vars: { UUID: { value: 'new-uuid' }, WS_PATH: { value: '/ws' } },
      kv_namespaces: { KV: { namespace_id: 'ns-1' }, K: { namespace_id: 'ns-1' } },
    }
    const merged = mergePagesDeploymentConfig(existing, managed)
    expect(merged.env_vars).toEqual({
      SOCKS5: { value: 'cfpilot:pass@203.0.113.9:32101' },
      PROXY_MODE: { value: 'only' },
      UUID: { value: 'new-uuid' },
      WS_PATH: { value: '/ws' },
    })
    expect(merged.kv_namespaces).toEqual({
      KV: { namespace_id: 'ns-1' },
      EXTRA: { namespace_id: 'ns-extra' },
      K: { namespace_id: 'ns-1' },
    })
    expect(merged.compatibility_date).toBe('2026-01-01')
    expect(merged.compatibility_flags).toEqual(['nodejs_compat'])
  })

  it('没有既有配置时（首次部署）使用本次变量与 KV 绑定', () => {
    const merged = mergePagesDeploymentConfig(undefined, {
      env_vars: { UUID: { value: 'u' } },
      kv_namespaces: { KV: { namespace_id: 'ns-1' } },
    })
    expect(merged.env_vars).toEqual({ UUID: { value: 'u' } })
    expect(merged.kv_namespaces).toEqual({ KV: { namespace_id: 'ns-1' } })
  })
})