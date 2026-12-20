-- 由 npm run seed:gen 生成；可重复执行;
-- wrangler d1 execute studio-db --local --file=migrations/0002_seed.sql;
INSERT OR REPLACE INTO topics(slug,title,mode,model_id,chapters,published_at) VALUES ('kafka','Kafka 技术学习','github','@cf/openai/gpt-oss-120b',11,1797746200752);
