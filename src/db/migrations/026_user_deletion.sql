-- 保留用户 ID，历史提交、项目活动和用量仍指向原来的成员。
ALTER TABLE users ADD COLUMN deleted_at INTEGER
  CHECK (deleted_at IS NULL OR status = 'disabled');
