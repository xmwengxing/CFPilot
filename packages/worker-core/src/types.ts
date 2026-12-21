/**
 * CFPilot 边缘内核 —— 共享类型定义
 */

/** Worker 运行时环境变量 */
export interface Env {
  /** KV 命名空间绑定（未绑定时内核降级为内存存储，仅用于本地调试） */
  KV?: KVNamespace
  /** 面板初始密码（部署向导注入，首次启动后写入 KV 哈希） */
  PANEL_PASSWORD?: string
  /** 面板访问路径（不设则随机生成） */
  PANEL_PATH?: string
  /** 长期扫描回填令牌 */
  SCANNER_TOKEN?: string
  /**
   * 数据面域名（拆分部署时使用）。
   * 控制面生成订阅时用它作为节点地址；不设则回落到 subDomain 或请求域名。
   */
  DATA_HOST?: string
  /** VLESS UUID 覆盖值 */
  UUID?: string
  /** Trojan 密码（明文，仅用于生成订阅与数据面认证） */
  TROJAN_PASSWORD?: string
  /** WebSocket 路径（`WS_PATH` 优先，兼容 `PATH`） */
  WS_PATH?: string
  PATH?: string
  /** 是否启用 Trojan 入站（兼容旧名 `TROJAN`） */
  ENABLE_TROJAN?: string
  TROJAN?: string
  /** 是否启用 XHTTP 入站（兼容旧名 `XHTTP`） */
  ENABLE_XHTTP?: string
  XHTTP?: string
  /** XHTTP 订阅模式：packet-up（默认）| stream-one */
  XHTTP_MODE?: string
  /** 数据面实现（仅 `self`，纯自研） */
  DATAPLANE?: string
  /** 客户端 TLS 指纹（uTLS 枚举；留空 = 不伪装） */
  CLIENT_FINGERPRINT?: string
  /** 是否在订阅节点里启用 ECH（客户端侧能力） */
  ECH?: string
  /** ECH 查询用服务器名（留空用 cloudflare-ech.com） */
  ECH_HOST?: string
  /** 自定义 ECH DNS（DoH 地址，留空用客户端默认） */
  ECH_DNS?: string
  /** 出站代理 IP 池 */
  PROXYIP?: string
  /** SOCKS5 代理 host:port */
  SOCKS5?: string
  /** HTTP 代理 host:port */
  HTTP_PROXY?: string
  /**
   * 允许对「已走落地代理」与「非 443/80 端口」的连接也做无下行自动重拨。
   * 默认关闭：自动重拨可能让同一请求在另一个上游被重复执行。
   */
  AGGRESSIVE_REDIAL?: string
  /** NAT64 前缀，例如 64:ff9b:: */
  NAT64?: string
  /** 手动优选池 */
  ADD?: string
  /** 远程 TXT 优选 API */
  ADDAPI?: string
  /** 远程 CSV 测速结果 */
  ADD_CSV?: string
  /** 最低下载速度阈值（MB/s） */
  DLS?: string
  /** 最高延迟阈值（ms） */
  MAX_LATENCY?: string
  /** 并发竞速拨号 */
  TCP_CONCURRENT_DIAL?: string
  /** 数据面单连接流量上限（MB，0 或留空 = 不限制） */
  DATA_BUDGET_MB?: string
  /** 出站单次连接超时（ms），默认 5000 */
  DIAL_CONNECT_MS?: string
  /** 单次拨号总预算（ms，覆盖 DoH + 连接竞速），默认 15000 */
  DIAL_BUDGET_MS?: string
  /** DoH 解析的独立短预算（ms），默认 1200 */
  DOH_BUDGET_MS?: string
  /** 下行静默判定窗口（ms），默认 2500 */
  DIAL_STALL_MS?: string
  /** 假活时最多依次尝试几个反代入口，默认 4 */
  RELAY_REDIAL_MAX?: string
  /** 出站前是否自动 DoH 解析目标域名以获得优选 IP 候选 */
  RESOLVE_PREFERRED?: string
  /** 自定义反代入口池（每行一条） */
  RELAY_POOL?: string
  /** 是否启用内置反代入口表 */
  USE_BUILTIN_RELAY?: string
  [key: string]: unknown
}

/** 用户可配置项（KV CONFIG > 环境变量 > 内置默认值） */
/**
 * 代理调度模式。
 *
 * 决定「配了代理之后，出站流量按什么顺序尝试各条通道」。
 *
 * - `only`（默认）：有代理只走代理；代理全失败直接抛错（不再静默回退反代池）。
 *   **绝不直连** —— 直连会暴露 Cloudflare 原生出口 IP，
 *   与用户「配置代理是为了指定出口」的意图相悖。
 * - `global`：代理优先；全失败 → 回退直连/优选 → 反代池。
 * - `fallback`：直连/优选优先；失败 → 代理 → 反代池。
 * - `smart`：目标是 Cloudflare 网段 → 代理优先（直连必然被拒）；
 *   否则直连优先（省代理连接数），失败再走代理。
 */
export type ProxyMode = 'only' | 'global' | 'fallback' | 'smart'

/**
 * 出站代理类型（单一来源，此前在 proxy-pool.ts 与 outbound/route.ts 各定义一份，
 * 靠结构等价「恰好能赋值」—— 一方加成员就会静默不一致，P2 #19 收口）。
 */
export type ProxyKind = 'direct' | 'socks5' | 'http' | 'https'

export interface UserConfig {
  /** VLESS UUID */
  uuid: string
  /** Trojan 密码（明文，仅用于生成订阅） */
  trojanPassword: string
  /** VLESS WebSocket 路径 */
  wsPath: string
  /** Trojan WebSocket 路径 */
  trojanPath: string
  /** VLESS XHTTP 路径 */
  xhttpPath: string
  /** L2 手动优选池 */
  add: string
  /** L3 远程 TXT API 池（换行或逗号分隔） */
  addApi: string
  /** L4 远程 CSV 池 */
  addCsv: string
  /** 是否启用内置「官方优选 IP」来源 */
  poolOfficial: boolean
  /** 官方优选 IP 生成数量 */
  officialCount: number
  /** 是否启用内置「优选域名」来源 */
  poolDomain: boolean
  /** 优选域名取样数量 */
  domainCount: number
  /** 是否启用「手动优选 IP」（本地真连接池 + ADD 文本） */
  poolManual: boolean
  /**
   * 国家 / 地区筛选（逗号分隔的国家代码，如 `HK,JP,SG`；空 = 不限）。
   *
   * 只能作用于「已知机房」的条目：Cloudflare 的 anycast IP 本身没有国家归属，
   * 真正落地到哪个机房由就近路由决定。随机生成的官方 IP 机房未知，会被排除。
   */
  poolCountries: string
  /** CSV 最低下载速度阈值（MB/s），0 表示不限制 */
  dls: number
  /** CSV 最高延迟阈值（ms），0 表示不限制 */
  maxLatency: number
  /** 合并去重后保留的最大节点数 */
  maxNodes: number
  /** ProxyIP 池（出站落地代理） */
  proxyIp: string
  /** SOCKS5 代理 host:port */
  socks5: string
  /** HTTP 代理 host:port */
  httpProxy: string
  /**
   * 代理调度模式。
   *
   * 决定「配了代理之后，出站流量按什么顺序尝试各条通道」。
   *
   * - `only`（默认）：有代理只走代理；代理全失败直接抛错（不再静默回退反代池）。
   *   **绝不直连** —— 直连会暴露 Cloudflare 原生出口 IP。
   * - `global`：代理优先；全失败 → 回退直连/优选 → 反代池。
   * - `fallback`：直连/优选优先；失败 → 代理 → 反代池。
   * - `smart`：目标是 Cloudflare 网段 → 代理优先（直连必然被拒）；
   *   否则直连优先（省代理连接数），失败再走代理。
   */
  proxyMode: ProxyMode
  /** NAT64 前缀 */
  nat64: string
  /** 是否开启并发竞速拨号 */
  concurrentDial: boolean
  /**
   * 数据面**单条连接**的流里上限（MB，上下行合计）。
   *
   * 默认 512；显式设为 `0` 表示不限制（逃生口，旧行为）。
   *
   * 为什么需要：控制面的进度预算（`CpuBudget`）只约束订阅生成这类同步计算，
   * 数据面中继连接完全不受约束。一条超大流量连接会持续吃掉账号级 CPU 配额，
   * 额度耗尽后**所有**请求一起 503，而日志里看不出是哪条连接造成的。
   *
   * 设置后超限会主动断开该连接（WebSocket **1013** / XHTTP 正常收尾），
   * 客户端会重连：牺牲单条大流量会话，保住整个部署可用。
   */
  dataBudgetMB: number
  /**
   * 出站拨号时序参数（P1 #11，走 KV > env > default 三层）。
   *
   * 此前这些全是散落在各模块的硬编码常量：WS 主路径传 5s、重拨 3s、
   * XHTTP 两处都不传（落到 8s 默认值），`budgetMs` 更是全项目没有调用方
   * 传入。把它们集中到配置层后，晚高峰可以调大静默窗口、弱网可以调小
   * 连接超时，不必改源码发版。
   *
   * 所有值在 `mergeConfig` 里都会 clamp 到安全区间 —— 防止填 0 把
   * 代理握手超时关掉（铁律 15），或填超大值顶穿 §31 的 6 连接预算。
   */
  /** 单次出站连接超时（ms） */
  dialConnectMs: number
  /** 单次拨号总预算（ms，覆盖 DoH 解析 + 连接竞速） */
  dialBudgetMs: number
  /** DoH 解析的独立短预算（ms）：超时就放弃解析、直接用域名直连候选 */
  dohBudgetMs: number
  /** 下行静默判定窗口（ms）：建连后这么久没收到任何字节就判假活 */
  dialStallMs: number
  /** 假活时最多依次尝试几个反代入口 */
  relayRedialMax: number
  /**
   * 自定义反代入口池（每行一条，支持 `IP` / `IP:端口` / `域名`）。
   *
   * 反代入口是**第三方服务器**，收到 TLS ClientHello 后按 **SNI** 转发到目标。
   * 这是打通 **Cloudflare 网段目标**的唯一手段 ——
   * Worker 不能连回 Cloudflare 自家 Anycast 入口（`TCP Loop detected`），
   * 而大量目标站解析到的正是 Cloudflare 网段。
   *
   * 留空则只用内置表（见 `useBuiltinRelay`）。
   */
  relayPool: string
  /**
   * 目标域名 → 固定落地 IP（每行 `域名=IP[:端口]`，可逗号分隔多个 IP）。
   *
   * 命中后该域名不再交给运行时 DNS 或逐家 DoH 轮询，只连这里写明的地址。
   * 用于「权威 DNS 把流量分散到多家 CDN、不同落地节点待遇不同」的站点：
   * 固定落点后出口稳定，不再出现刷新时好时坏。
   *
   * 只填 IPv4 字面量，端口可省略。留空表示不启用（默认）。
   * 不硬编码任何第三方地址，全部由用户按需自配。
   */
  pinnedHosts: string
  /**
   * 是否启用**内置**反代入口表。
   *
   * 内置表与「自定义反代入口池」一致（内置 24 条固定 IP 入口）。
   * 依赖社区第三方服务。关闭后只用用户在 `relayPool` 里自配的入口 ——
   * 自配入口不依赖任何第三方。
   *
   * 默认 true（开箱即用）。
   */
  useBuiltinRelay: boolean
  /**
   * 是否在出站前自动用 DoH 解析目标域名以获得优选 IP 候选。
   *
   * 机制与 DoH 逐级回退、「预加载竞速」一致：
   * TXT 记录里的社区优选 IP 库优先，回退 A / AAAA。
   *
   * 为什么需要：Worker **连不回 Cloudflare 自家的 Anycast 地址**
   * （`1.1.1.1` / `104.16.0.1` 一律被拒）。目标域名若解析到 CF 网段，
   * 直连必然失败；解析出的第三方 IP 才是可用候选。
   * Cloudflare 网段的解析结果会被自动降权（见 `outbound/route.ts`）。
   *
   * 关闭则只用手工配置的优选 IP，不产生额外 DoH 请求。
   */
  resolvePreferred: boolean
  /**
   * 无下行自动重拨的激进模式。
   *
   * 默认 false：只对「直连出口 + 443/80 端口」允许切换到内置反代入口。
   * 置 true 会放开通道与端口限制，代价是可能产生重复请求。
   */
  aggressiveRedial: boolean
  /** 是否启用 Trojan 入站 */
  enableTrojan: boolean
  /** 是否启用 XHTTP 入站 */
  enableXhttp: boolean
  /**
   * XHTTP 上行模式（只影响订阅下发的 `mode`，与入站路径无关）。
   *
   * - `packet-up`（默认）：上行拆成多个短 POST、下行独立 GET，不依赖全双工，
   *   Cloudflare Pages / Workers 上兼容性最强；
   * - `stream-one`：单请求全双工（POST 请求体上行、响应体下行），部分部署
   *   （自定义域名 + 已开启 gRPC）实测更稳，但 CF 边缘会缓冲 POST 请求体，
   *   未开启 gRPC 时服务端看不到首包会死锁。
   *
   * 数据面两种模式都已实现（见 protocols/xhttp.ts），这里只切换订阅口径。
   */
  xhttpMode: 'packet-up' | 'stream-one'
  /** 订阅使用的域名覆盖（留空则使用请求来源域名） */
  subDomain: string
  /** 订阅协议 */
  subProtocol: 'vless' | 'trojan' | 'both'
  /** 订阅传输方式 */
  subTransport: 'ws' | 'xhttp' | 'both'
  /**
   * 订阅下发的**节点形态组合**（多选，逗号分隔）。
   *
   * 可选值：
   *   - `vless-ws`     VLESS over WebSocket
   *   - `vless-xhttp`  VLESS over XHTTP
   *   - `trojan`       Trojan over WebSocket
   *
   * ## 为什么需要它
   *
   * 原来的 `subProtocol`（vless/trojan/both）× `subTransport`（ws/xhttp/both）
   * 是**两个独立开关**，组合起来会生成
   * `vless+ws` / `vless+xhttp` / `trojan+ws` 三种形态 —— 节点数被**乘三**。
   * 用户只想用 vless+ws 时也会收到另外两种，于是：
   *   - 客户端里出现大量用不了的节点（Trojan 需另行配置）；
   *   - 延迟测试里一堆 `-1`，看起来像「节点坏了」。
   *
   * 改成**显式勾选**后，订阅只包含用户真正要的形态。
   *
   * 默认勾选 `vless-ws` + `vless-xhttp`：实测新版 mihomo 内核（1.19+）已稳定支持 XHTTP，两种形态兼容性都好，开箱即用；老客户端忽略不认识的 xhttp 节点，不影响 WS 节点。
   */
  subVariants: string
  /**
   * 订阅名称：客户端导入订阅后自动填入的名字（如 Clash Verge 的配置名）。
   *
   * 历史上文件名写死 `CFPilot.yaml`，部分客户端会把**扩展名也带进名称**
   * （导入后显示"CFPilot.yaml"）。这里允许自定义，且渲染时不再附加扩展名。
   * 仅影响展示名，不影响协议内容。
   */
  subName: string
  /**
   * 订阅节点下发的端口（多选，逗号分隔）。
   *
   * Cloudflare 的 TLS 端口除 443 外还有 2053/2083/2087/2096/8443，
   * 部分网络环境 443 被针对性干扰时换端口即可恢复。
   *
   * 语义：
   *   - 每个「自动池」条目（官方 IP / 优选域名 / 远程池）按勾选的端口各生成一份；
   *   - 「手动池」里显式写了 `IP:端口` 的条目保持原端口，不参与乘法
   *     （用户手动指定即意图，避免被乘成 N 份）。
   *
   * 留空或解析失败 = 只用 443。
   */
  subPorts: string
  /** 客户端指纹 */
  clientFingerprint: string
  /**
   * 是否下发 ECH（Encrypted Client Hello）参数。
   *
   * ECH 让客户端把 TLS ClientHello 里的 SNI 加密，隐藏真实访问的域名。
   * 这是**客户端侧**的能力，内核只负责把参数写进订阅：
   *   - Clash / mihomo：写 `ech-opts`，并**停发 `client-fingerprint`**
   *     （uTLS 指纹与 ECH 同时开启会让所有节点握手失败）；
   *   - sing-box：不写（`query_server_name` 是 1.13 字段，旧内核严格解码会拒整份配置）；
   *   - 分享链接：写 `ech=<域名>+<DoH>`，v2rayN 识别，其它客户端忽略。
   *
   * 默认关闭。
   */
  ech: boolean
  /** ECH 查询用的服务器名（对外隐藏的 SNI），留空用 cloudflare-ech.com */
  echHost: string
  /** 自定义 ECH DNS（DoH 地址），留空用客户端默认 */
  echDns: string
  /** 是否下发 TLS Fragment 参数（部分内核支持该扩展） */
  tlsFragment: boolean
  /** TLS Fragment 长度范围 */
  tlsFragmentSize: string
  /** TLS Fragment 延迟范围 */
  tlsFragmentDelay: string
  /**
   * 订阅链接模式。
   *
   * - `legacy`（默认）：`/sub/<UUID>`，永久有效、复制即用，适合绝大多数场景。
   * - `signed`：`/sub/v1.<exp>.<nonce>.<sig>`，HMAC 签名，可一键轮换让旧链接全部失效。
   *
   * ⚠️ 切到 `signed` 之后**经典链接立即 403**，每台设备都要重新导入新链接。
   * 面板因此在「订阅中心」里做了「先签发、后启用」的两步流程与醒目提示。
   */
  subToken: 'legacy' | 'signed'
  /**
   * 签名链接有效期（天）。
   *
   * `0`（默认）= 永久。**不建议设成很短**：客户端只在定时器到点时重新拉取订阅，
   * 链接过期只会让「更新」失败（节点本身照旧可用），用户却必须重新导入一次。
   * 真正的止损手段是「轮换密钥」，不是短 TTL。
   */
  subTokenTtlDays: number
  /**
   * 是否开放 `/__unlock_probe`（出口体检端点）。
   *
   * 该端点会用 Worker 的出站访问几个固定的检测地址，返回「当前机房出口能到哪些服务」。
   * 关闭时端点一律 404（等价于不存在），避免被当成免费的探测服务滥用。
   *
   * 默认关闭 —— 它只对「想知道自己这条链路能干什么」的用户有价值。
   */
  unlockProbe: boolean
  /**
   * UDP 处理模式（VLESS `command=0x02`）。
   *
   * Workers **没有 UDP socket**，任意目标的 UDP（游戏 / QUIC / STUN）物理上无法转发。
   * 唯一可行的是 **DNS（UDP/53）**：把查询改走 DoH（HTTPS），再把响应封回 UDP 帧。
   *
   * - `off`（默认）：与历史行为一致，收到 UDP 命令直接 1002 关闭。
   * - `doh`：仅端口 53 走 DoH，其余端口仍明确拒绝。
   *
   * 开启后客户端把 DNS 走代理时不再断流 —— 这是「能连上但打不开网页」的常见根因。
   */
  udpDns: 'off' | 'doh'
  /** UDP/53 转 DoH 时使用的 DoH 端点（必须是**非 Cloudflare** 域名） */
  udpDnsEndpoint: string
}

/** 优选节点条目 */
export interface NodeEntry {
  /** IP 或优选域名 */
  ip: string
  /** 端口 */
  port: number
  /** 备注 / 机房三字码 */
  remark: string
  /** 机房代码 */
  colo: string
  /** 延迟（ms） */
  latency: number
  /** 下载速度（MB/s） */
  speed: number
  /**
   * 来源：manual 侧（local / add）、official（内置随机）、domain（内置域名库）、远程（addapi / addcsv）
   */
  source: NodeSource
  /** 所属国家代码（由 colo 反推；未知为空串） */
  country?: string
}

/** 节点来源标识 */
export type NodeSource = 'local' | 'add' | 'official' | 'domain' | 'addapi' | 'addcsv'

/** 订阅输出格式 */
export type SubFormat = 'base64' | 'clash' | 'singbox' | 'v2ray' | 'surge'
