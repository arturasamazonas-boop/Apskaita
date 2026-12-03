-- Corrections in place. Until now a posted journal entry or invoice could only be corrected by another document
-- (reversal, correction, credit note). The accountant asked to correct and delete on the document itself.
--
-- The rows stay protected from accidental change: UPDATE and DELETE are still refused unless the transaction has
-- declared the change with  SELECT set_config('app.allow_change', 'on', true)  – which only the application's own
-- edit and delete functions do, each of them writing what was there before to the append-only audit log.
-- Locked periods and the debit = credit rule apply to these changes as they do to new entries.

CREATE FUNCTION forbid_change_unless_authorized() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF coalesce(current_setting('app.allow_change', true), '') = 'on' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'IMMUTABLE: % on % is not allowed', TG_OP, TG_TABLE_NAME;
END $$;

DROP TRIGGER journal_entries_immutable ON journal_entries;
CREATE TRIGGER journal_entries_immutable BEFORE UPDATE OR DELETE ON journal_entries FOR EACH ROW EXECUTE FUNCTION forbid_change_unless_authorized();
DROP TRIGGER journal_lines_immutable ON journal_lines;
CREATE TRIGGER journal_lines_immutable BEFORE UPDATE OR DELETE ON journal_lines FOR EACH ROW EXECUTE FUNCTION forbid_change_unless_authorized();
DROP TRIGGER invoices_immutable ON invoices;
CREATE TRIGGER invoices_immutable BEFORE UPDATE OR DELETE ON invoices FOR EACH ROW EXECUTE FUNCTION forbid_change_unless_authorized();
DROP TRIGGER invoice_lines_immutable ON invoice_lines;
CREATE TRIGGER invoice_lines_immutable BEFORE UPDATE OR DELETE ON invoice_lines FOR EACH ROW EXECUTE FUNCTION forbid_change_unless_authorized();
DROP TRIGGER invoice_vat_rows_immutable ON invoice_vat_rows;
CREATE TRIGGER invoice_vat_rows_immutable BEFORE UPDATE OR DELETE ON invoice_vat_rows FOR EACH ROW EXECUTE FUNCTION forbid_change_unless_authorized();

-- A locked period stays locked for changes too: neither the old nor the new date of an entry may fall into it.
CREATE FUNCTION check_period_open_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE locked date;
BEGIN
  SELECT locked_through INTO locked FROM company_settings WHERE id = 1;
  IF locked IS NOT NULL AND OLD.entry_date <= locked THEN
    RAISE EXCEPTION 'PERIOD_LOCKED: % is on or before locked date %', OLD.entry_date, locked;
  END IF;
  IF TG_OP = 'UPDATE' AND locked IS NOT NULL AND NEW.entry_date <= locked THEN
    RAISE EXCEPTION 'PERIOD_LOCKED: % is on or before locked date %', NEW.entry_date, locked;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER journal_entries_period_change BEFORE UPDATE OR DELETE ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION check_period_open_change();

-- Lines added to, changed in or removed from an entry of a locked period.
CREATE FUNCTION check_line_period_open() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE locked date; d date; eid bigint;
BEGIN
  SELECT locked_through INTO locked FROM company_settings WHERE id = 1;
  IF locked IS NULL THEN IF TG_OP = 'DELETE' THEN RETURN OLD; END IF; RETURN NEW; END IF;
  IF TG_OP = 'DELETE' THEN eid := OLD.entry_id; ELSE eid := NEW.entry_id; END IF;
  SELECT entry_date INTO d FROM journal_entries WHERE id = eid;
  IF d IS NOT NULL AND d <= locked THEN
    RAISE EXCEPTION 'PERIOD_LOCKED: % is on or before locked date %', d, locked;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER journal_lines_period BEFORE INSERT OR UPDATE OR DELETE ON journal_lines
  FOR EACH ROW EXECUTE FUNCTION check_line_period_open();

-- Debit = credit after a change as well: checked at commit for every entry that still exists.
CREATE FUNCTION check_entry_balanced_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE d numeric; c numeric; n int; eid bigint;
BEGIN
  IF TG_OP = 'DELETE' THEN eid := OLD.entry_id; ELSE eid := NEW.entry_id; END IF;
  IF NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = eid) THEN RETURN NULL; END IF;
  SELECT coalesce(sum(debit),0), coalesce(sum(credit),0), count(*) INTO d, c, n FROM journal_lines WHERE entry_id = eid;
  IF n < 2 OR d <> c OR d = 0 THEN
    RAISE EXCEPTION 'UNBALANCED: journal entry % debit % credit % lines %', eid, d, c, n;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER journal_lines_balanced_change AFTER UPDATE OR DELETE ON journal_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_entry_balanced_change();

-- When and by whom a posted record was last changed in place (the details are in the audit log).
ALTER TABLE journal_entries ADD COLUMN edited_at timestamptz, ADD COLUMN edited_by bigint REFERENCES users(id);
ALTER TABLE invoices ADD COLUMN edited_at timestamptz, ADD COLUMN edited_by bigint REFERENCES users(id), ADD COLUMN revision int NOT NULL DEFAULT 1;

-- A sales invoice issued here is corrected and annulled on its own row (no separate "correction" document):
-- when it was annulled and why, and what it said before (kept for the reissued PDF and the invoice card).
ALTER TABLE invoices ADD COLUMN annulled_at timestamptz, ADD COLUMN annul_reason text NOT NULL DEFAULT '', ADD COLUMN annulled_content jsonb;
-- An annulled invoice has no amounts and therefore no journal entry.
ALTER TABLE invoices DROP CONSTRAINT invoices_entry_required;
ALTER TABLE invoices ADD CONSTRAINT invoices_entry_required CHECK (journal_entry_id IS NOT NULL OR (net_total=0 AND vat_total=0 AND gross_total=0));
