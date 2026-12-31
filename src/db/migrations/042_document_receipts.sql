-- A receipt shares the reply's lifecycle, revision guards and visibility.
-- Never store a page bitmap, document body, model output or credential here.
ALTER TABLE project_chat_messages ADD COLUMN document_receipts_json TEXT;
