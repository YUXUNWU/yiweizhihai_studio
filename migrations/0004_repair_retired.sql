-- 线上已有一个退役模型任务被回队为 queued，会持续阻塞队列；部署时改为失败终态，等待用户改模型重试
UPDATE topic_queue SET status='failed', error=COALESCE(error, '模型已退役，请在队列中改模型重试'), updated_at=CAST(strftime('%s','now') AS INTEGER)
WHERE model_id='@cf/nvidia/nemotron-3-120b-a12b' AND status IN ('queued', 'quota_paused');
