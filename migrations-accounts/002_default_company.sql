-- The company a person lands in after signing in. When none is chosen: the main environment that existed before
-- accounts if the person is its member, otherwise the company they joined first.
ALTER TABLE account_users ADD COLUMN default_company_id bigint REFERENCES companies(id) ON DELETE SET NULL;
