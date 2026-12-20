-- 长期待办队列（事实源）：跨天驻留，Queues Free 只有 24h 留存，不能当仓库用
CREATE TABLE IF NOT EXISTS topic_queue (
  id            TEXT PRIMARY KEY,
  slug          TEXT NOT NULL UNIQUE,
  title         TEXT NOT NULL,
  model_id      TEXT NOT NULL,
  mode          TEXT NOT NULL,
  depth         TEXT NOT NULL DEFAULT 'deep',
  priority      TEXT NOT NULL DEFAULT 'night',
  cover_ai_image INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'queued',
  est_neurons   INTEGER NOT NULL DEFAULT 0,
  used_neurons  INTEGER NOT NULL DEFAULT 0,
  run_id        TEXT,
  attempts      INTEGER NOT NULL DEFAULT 0,
  error         TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_queue_order ON topic_queue(status, priority DESC, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_queue_status ON topic_queue(status);

-- 运行态与进度（Workflow 自身持久化执行状态，这里只存面向 UI 的摘要）
CREATE TABLE IF NOT EXISTS runs (
  run_id      TEXT PRIMARY KEY,
  topic_id    TEXT NOT NULL,
  instance_id TEXT,
  status      TEXT NOT NULL,
  stage       TEXT NOT NULL,
  detail      TEXT,
  started_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

-- 额度账本：按 UTC 日期分桶（额度 00:00 UTC 重置，不是北京时间零点）
CREATE TABLE IF NOT EXISTS ledger (
  utc_day      TEXT PRIMARY KEY,
  estimated    INTEGER NOT NULL DEFAULT 0,
  actual       INTEGER NOT NULL DEFAULT 0,
  topics_done  INTEGER NOT NULL DEFAULT 0,
  quota_paused INTEGER NOT NULL DEFAULT 0
);

-- 已上线主题索引（静态 topics.json 由构建期生成，这里供 API/队列查重）
CREATE TABLE IF NOT EXISTS topics (
  slug         TEXT PRIMARY KEY,
  title        TEXT NOT NULL,
  mode         TEXT NOT NULL,
  model_id     TEXT NOT NULL,
  chapters     INTEGER NOT NULL DEFAULT 0,
  published_at INTEGER NOT NULL
);
