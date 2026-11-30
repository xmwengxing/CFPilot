function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function monitorSeconds(milliseconds: unknown): string {
  return typeof milliseconds === 'number' && Number.isFinite(milliseconds) && milliseconds > 0
    ? String(Math.max(5, Math.round(milliseconds / 1000)))
    : ''
}

export function meshProfileFormValues(saved: Record<string, unknown>): Record<string, string | boolean> {
  // 后端档案只保留 relayServers 数组；面板的输入框是扁平的。
  // 不从数组回填时，服务重启/换档案后服务器中继看起来「丢了」，一保存就被清空。
  const relays = Array.isArray(saved.relayServers) ? saved.relayServers : []
  const relay = relays[0] && typeof relays[0] === 'object' ? relays[0] as Record<string, unknown> : {}
  return {
    meshNetwork: text(saved.networkName),
    meshPsk: text(saved.psk),
    meshVirtualIp: text(saved.virtualIp),
    meshListen: text(saved.listen),
    meshTunName: text(saved.tunName),
    meshRelayDomain: text(saved.relayDomain),
    meshRelayRoom: text(saved.relayRoom),
    meshRelayConnectIp: text(saved.relayConnectIp),
    meshEnableDegrade: saved.enableDegrade !== false,
    meshEnablePunch: saved.disablePunch !== true,
    meshEnablePortMap: saved.enablePortMap === true,
    meshMonitorEndpoint: text(saved.monitorEndpoint ?? saved.monitoringEndpoint),
    meshMonitorToken: text(saved.monitorToken ?? saved.monitoringToken),
    meshMonitorInterval: text(saved.monitorInterval ?? monitorSeconds(saved.monitoringIntervalMs)),
    meshMonitorAlias: text(saved.monitorAlias ?? saved.monitoringAlias),
    meshRelayServerId: text(saved.relayServerId ?? relay.nodeId),
    meshRelayServerAddr: text(saved.relayServerAddr ?? relay.addr),
    meshRelayServerToken: text(saved.relayServerToken ?? relay.token),
    meshRelayServerMode: saved.relayServerMode === 'blind' || relay.blind === true ? 'blind' : 'token',
    meshInviteInput: '',
  }
}

export function meshInviteFormValues(invite: Record<string, unknown>): Record<string, string> {
  const suggestedIp = text(invite.suggestedIp)
  const relays = Array.isArray(invite.relayServers) ? invite.relayServers : []
  const relay = relays[0] && typeof relays[0] === 'object' ? relays[0] as Record<string, unknown> : {}
  return {
    meshNetwork: text(invite.network),
    meshPsk: text(invite.psk),
    ...(suggestedIp ? { meshVirtualIp: suggestedIp } : {}),
    meshRelayDomain: text(invite.relayDomain),
    meshRelayRoom: text(invite.relayRoom),
    meshRelayConnectIp: text(invite.relayConnectIp),
    meshRelayServerId: text(relay.nodeId),
    meshRelayServerAddr: text(relay.addr),
    meshRelayServerToken: text(relay.token),
    meshRelayServerMode: relay.blind === true ? 'blind' : 'token',
    meshMonitorEndpoint: text(invite.monitoringEndpoint),
    meshMonitorToken: text(invite.monitoringToken),
    meshMonitorInterval: monitorSeconds(invite.monitoringIntervalMs),
  }
}
