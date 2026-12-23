-- Apžvalga: which status rows the company shows on its home page, their order, and the limits behind the colours.
ALTER TABLE company_settings ADD COLUMN overview_settings jsonb NOT NULL DEFAULT '{}';
