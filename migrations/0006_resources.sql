-- PDF 资源模式：前端提取每页文本后存 D1，生成阶段以该资源替代搜索抓取
CREATE TABLE IF NOT EXISTS resources (
  id         TEXT PRIMARY KEY,
  title      TEXT NOT NULL,
  file_name  TEXT,
  page_count INTEGER NOT NULL,
  pages_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
ALTER TABLE topic_queue ADD COLUMN source_type TEXT NOT NULL DEFAULT 'search';
ALTER TABLE topic_queue ADD COLUMN resource_id TEXT;
