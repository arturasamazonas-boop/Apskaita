-- The AI connector now completes the bookkeeping (approves drafts, reconciles the bank, posts journal entries).
-- 1. Every journal entry says through what it was made: NULL – a person in the program, 'ai_connector' – the
--    connector acting for that person. The audit log already has the "actor" column for the same purpose.
ALTER TABLE journal_entries ADD COLUMN via text;

-- 2. A bank reconciliation can be taken back (reversal entry in the ledger, the transaction returns to the open
--    ones). Its allocation rows are then removed – by the application's own function only, which writes them to the
--    audit log first – so that the invoice is unpaid again and can itself be corrected or deleted. Like the ledger
--    tables since migration 031, the rows stay protected from any other change.
DROP TRIGGER allocations_immutable ON allocations;
CREATE TRIGGER allocations_immutable BEFORE UPDATE OR DELETE ON allocations FOR EACH ROW EXECUTE FUNCTION forbid_change_unless_authorized();
