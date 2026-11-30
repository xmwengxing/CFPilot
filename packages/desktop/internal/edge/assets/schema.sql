-- MobiHop 云监测台 D1 schema（与 cf-monitor 历史一致，合并后随统一 Worker 使用）
CREATE TABLE IF NOT EXISTS devices (
  node_id TEXT PRIMARY KEY,
  alias TEXT,
  virtual_ipv4 TEXT,
  version TEXT,
  last_ip TEXT,
  online INTEGER NOT NULL DEFAULT 0,
  last_seen_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_devices_last_seen ON devices(last_seen_ms DESC);

CREATE TABLE IF NOT EXISTS auth (
  id INTEGER PRIMARY KEY,
  password_hash TEXT,
  salt TEXT,
  updated_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at_ms);

-- 0003：监测台 v2（设备指标、历史样本、哈希会话、登录限流）
-- 说明：0001/0002 保持原样，便于已部署库按顺序升级。

ALTER TABLE devices ADD COLUMN first_seen_ms INTEGER;
ALTER TABLE devices ADD COLUMN path_tier TEXT;
ALTER TABLE devices ADD COLUMN relay_connected INTEGER;
ALTER TABLE devices ADD COLUMN direct_peers INTEGER;
ALTER TABLE devices ADD COLUMN relay_peers INTEGER;
ALTER TABLE devices ADD COLUMN total_peers INTEGER;
ALTER TABLE devices ADD COLUMN avg_rtt_ms INTEGER;
ALTER TABLE devices ADD COLUMN p95_rtt_ms INTEGER;
ALTER TABLE devices ADD COLUMN tx_bytes INTEGER;
ALTER TABLE devices ADD COLUMN rx_bytes INTEGER;
ALTER TABLE devices ADD COLUMN uptime_s INTEGER;
ALTER TABLE devices ADD COLUMN last_sample_bucket INTEGER;

UPDATE devices SET first_seen_ms = last_seen_ms WHERE first_seen_ms IS NULL;

CREATE TABLE IF NOT EXISTS device_samples (
  node_id TEXT NOT NULL,
  bucket_ms INTEGER NOT NULL,
  online INTEGER NOT NULL,
  path_tier TEXT,
  relay_connected INTEGER,
  direct_peers INTEGER,
  relay_peers INTEGER,
  avg_rtt_ms INTEGER,
  p95_rtt_ms INTEGER,
  tx_bytes INTEGER,
  rx_bytes INTEGER,
  PRIMARY KEY (node_id, bucket_ms)
);
CREATE INDEX IF NOT EXISTS idx_samples_bucket ON device_samples(bucket_ms DESC);
CREATE INDEX IF NOT EXISTS idx_devices_online_seen ON devices(online DESC, last_seen_ms DESC);
CREATE INDEX IF NOT EXISTS idx_devices_path_seen ON devices(path_tier, last_seen_ms DESC);

-- 会话只存 SHA-256(token)，不再存可用 Bearer；旧会话随重建失效（可接受，重新登录）。
CREATE TABLE IF NOT EXISTS sessions_v2 (
  token_hash TEXT PRIMARY KEY,
  csrf_hash TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL
);
DROP TABLE IF EXISTS sessions;
ALTER TABLE sessions_v2 RENAME TO sessions;
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at_ms);

CREATE TABLE IF NOT EXISTS auth_attempts (
  key TEXT PRIMARY KEY,
  window_start_ms INTEGER NOT NULL,
  count INTEGER NOT NULL
);

