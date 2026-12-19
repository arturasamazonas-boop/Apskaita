-- A one-time upload address may be for a file that is attached to an existing document (not filed as a new one).
ALTER TABLE mcp_uploads ADD COLUMN document_id text;
ALTER TABLE mcp_uploads DROP CONSTRAINT mcp_uploads_kind_check;
ALTER TABLE mcp_uploads ADD CONSTRAINT mcp_uploads_kind_check CHECK (kind IN ('bank_statement', 'invoice', 'attachment'));
