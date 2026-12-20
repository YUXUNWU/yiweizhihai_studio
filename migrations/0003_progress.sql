-- 执行过程与准实时额度：Workflow 每步/每轮 AI 调用写入，前端轮询展示
CREATE TABLE IF NOT EXISTS run_progress (
  run_id     TEXT PRIMARY KEY,
  stage      TEXT NOT NULL,
  detail     TEXT,
  neurons    INTEGER NOT NULL DEFAULT 0,
  log        TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);
