-- 队列可手动重排：sort_order 越小越先执行
ALTER TABLE topic_queue ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;
UPDATE topic_queue SET sort_order = CASE WHEN priority='now' THEN 0 ELSE created_at END;
CREATE INDEX IF NOT EXISTS idx_queue_sort ON topic_queue(status, sort_order ASC);
