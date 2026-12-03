// Changing a sales invoice issued here after it was approved.
// The change is made on the invoice itself (see correctInPlace in invoices/service.mjs): same invoice, same number,
// same journal entry, new content; the PDF is issued again, marked as corrected, and what the invoice said before
// is kept in the audit log. Annulment leaves the number in the list, marked as annulled, with no amounts.
// An invoice (annulled or not) can also be deleted outright: see deleteInvoice below.
// Allowed only while nothing depends on the invoice: not paid, no credit note, period not locked, VAT return and
// i.SAF for that month not marked as filed.
import {AppError, tx} from '../db.mjs';
import {requireCap} from '../auth/auth.mjs';
import {money} from '../lib/money.mjs';
import {createProposalVersion, approveProposal, rejectProposal} from '../invoices/service.mjs';

/** Reasons why the invoice can no longer be corrected or annulled (empty = allowed). */
export async function changeBlockers(db, invoiceId) {
  const inv = (await db.query(`SELECT i.*, d.workflow FROM invoices i LEFT JOIN documents d ON d.id=i.document_id WHERE i.id=$1`, [invoiceId])).rows[0];
  if (!inv) throw new AppError(404, 'not_found', 'Sąskaita nerasta.');
  const out = [];
  if (inv.register !== 'sales') out.push('Taisyti galima tik čia išrašytas pardavimo sąskaitas (pirkimo – iš naujo nuskaičius dokumentą).');
  if (!['invoice', 'vat_invoice'].includes(inv.doc_type)) out.push('Taisoma pati sąskaita, ne jos kreditinė sąskaita ar koregavimas.');
  if (inv.workflow !== 'generated' || inv.external_order_id) out.push('Sąskaita išrašyta ne šioje programoje (pvz., parduotuvės užsakymas).');
  const group = (await db.query(`SELECT id, doc_type, gross_total FROM invoices WHERE id=$1 OR related_invoice_id=$1`, [inv.id])).rows;
  if (group.some((g) => ['credit_note', 'debit_note'].includes(g.doc_type))) out.push('Sąskaitai jau išrašyta kreditinė / debetinė sąskaita.');
  const paid = (await db.query(`SELECT coalesce(sum(amount),0) AS v, count(*) AS n FROM allocations WHERE invoice_id = ANY($1::bigint[])`, [group.map((g) => g.id)])).rows[0];
  if (Number(paid.n) && !money.isZero(paid.v)) out.push(`Sąskaita (iš dalies) apmokėta (${money.norm(paid.v)} €) – pirmiausia atšaukite apmokėjimą arba išrašykite kreditinę sąskaitą.`);
  const company = (await db.query('SELECT locked_through FROM company_settings WHERE id=1')).rows[0];
  const date = String(inv.vat_point_date || inv.issue_date).slice(0, 10);
  if (company.locked_through && String(inv.issue_date).slice(0, 10) <= String(company.locked_through).slice(0, 10)) out.push(`Laikotarpis užrakintas (iki ${String(company.locked_through).slice(0, 10)}).`);
  const filed = (await db.query(`SELECT form FROM tax_filings WHERE period=$1 AND form IN ('FR0600','ISAF')`, [date.slice(0, 7)])).rows.map((r) => r.form);
  if (filed.length) out.push(`${date.slice(0, 7)} ${filed.join(' ir ')} jau pažymėta kaip pateikta – pakeitimą įforminkite kreditine sąskaita.`);
  // Annulled: corrected to zero (a fully credited invoice is not annulled – its credit note is a separate document).
  const corr = group.filter((g) => g.id === inv.id || g.doc_type === 'correction');
  const annulled = !!inv.annulled_at || (corr.length > 1 && money.isZero(money.sum(corr.map((g) => g.gross_total))));
  if (annulled) out.push('Sąskaita anuliuota.');
  return {invoice: inv, blockers: out, annulled};
}

/** Latest approved data of the invoice (the original or its last correction), as the starting point of a change. */
async function currentData(db, inv) {
  const p = (await db.query(`SELECT p.data FROM invoices i JOIN proposals p ON p.id=i.proposal_id WHERE i.id=$1 OR (i.related_invoice_id=$1 AND i.doc_type='correction') ORDER BY i.id DESC LIMIT 1`, [inv.id])).rows[0];
  const data = structuredClone(p.data);
  delete data.annul;
  // The correction keeps the issued number; it is not numbered again.
  return {...data, series: inv.series, number: inv.number, seriesCode: inv.series, issueHere: false, relatedInvoiceId: null, origin: 'correction',
    counterparty: {...data.counterparty, id: inv.counterparty_id ? String(inv.counterparty_id) : data.counterparty?.id}, acknowledgements: {}, confirmations: {}};
}

/** Open the invoice for changing: a correction proposal with its current content, reviewed and approved as usual. */
export async function startCorrection(pool, user, invoiceId) {
  requireCap(user, 'write');
  return tx(pool, async (db) => {
    const {invoice: inv, blockers} = await changeBlockers(db, invoiceId);
    if (blockers.length) throw new AppError(409, 'locked', blockers.join(' '));
    const data = await currentData(db, inv);
    const p = await createProposalVersion(db, {documentId: inv.document_id, kind: 'correction', data, userId: user.id, correctsInvoiceId: inv.id});
    await db.query(`UPDATE documents SET processing_status='needs_review', updated_at=now() WHERE id=$1`, [inv.document_id]);
    return {documentId: String(inv.document_id), proposalId: String(p.id)};
  });
}

/** Annul: every posted amount is reversed; the number stays (shown as annulled). */
export async function annulInvoice(pool, user, invoiceId, {reason}) {
  requireCap(user, 'approve');
  reason = String(reason || '').trim().slice(0, 300);
  if (reason.length < 3) throw new AppError(400, 'reason', 'Nurodykite anuliavimo priežastį.');
  const p = await tx(pool, async (db) => {
    const {invoice: inv, blockers} = await changeBlockers(db, invoiceId);
    if (blockers.length) throw new AppError(409, 'locked', blockers.join(' '));
    const data = {...(await currentData(db, inv)), annul: true, lines: [], notes: `Anuliuota: ${reason}`};
    return createProposalVersion(db, {documentId: inv.document_id, kind: 'correction', data, userId: user.id, correctsInvoiceId: inv.id});
  });
  try {
    const r = await approveProposal(pool, user, p.id, {contentHash: p.content_hash});
    return {ok: true, correctionId: String(r.invoiceId)};
  } catch (e) {
    await rejectProposal(pool, user, p.id, {contentHash: p.content_hash, reason: `Anuliuoti nepavyko: ${e.message}`.slice(0, 300)}).catch(() => {});
    throw e;
  }
}

// ------------------------------------------------------------------ deletion
/** Reasons why an invoice cannot be deleted outright (empty = allowed). */
export async function deleteBlockers(db, invoiceId) {
  const inv = (await db.query(`SELECT i.*, d.workflow FROM invoices i LEFT JOIN documents d ON d.id=i.document_id WHERE i.id=$1`, [invoiceId])).rows[0];
  if (!inv) throw new AppError(404, 'not_found', 'Sąskaita nerasta.');
  const out = [];
  if (inv.doc_type === 'correction') out.push('Koregavimas trinamas kartu su savo sąskaita – ištrinkite ją.');
  if (inv.external_order_id) out.push('Sąskaita sukurta iš parduotuvės užsakymo – ją panaikinkite kreditine sąskaita (kitaip užsakymas būtų importuotas iš naujo).');
  const group = (await db.query(`SELECT id, doc_type, series, number, journal_entry_id FROM invoices WHERE id=$1 OR related_invoice_id=$1`, [inv.id])).rows;
  const notes = group.filter((g) => String(g.id) !== String(inv.id) && ['credit_note', 'debit_note'].includes(g.doc_type));
  if (notes.length) out.push(`Pirmiausia ištrinkite jai išrašytą kreditinę / debetinę sąskaitą (${notes.map((g) => `${g.series} ${g.number}`.trim()).join(', ')}).`);
  const own = group.filter((g) => String(g.id) === String(inv.id) || g.doc_type === 'correction');
  const paid = (await db.query(`SELECT count(*) AS n FROM allocations WHERE invoice_id = ANY($1::bigint[])`, [own.map((g) => g.id)])).rows[0];
  if (Number(paid.n)) out.push('Sąskaitai priskirtas mokėjimas (banko ar kasos operacija) – pirmiausia atšaukite apmokėjimą.');
  const company = (await db.query('SELECT locked_through FROM company_settings WHERE id=1')).rows[0];
  const d10 = (v) => String(v instanceof Date ? v.toISOString() : v).slice(0, 10);
  if (company.locked_through && d10(inv.issue_date) <= d10(company.locked_through)) out.push(`Laikotarpis užrakintas (iki ${d10(company.locked_through)}).`);
  const date = d10(inv.vat_point_date || inv.issue_date);
  const forms = inv.register === 'sales' ? ['FR0600', 'ISAF'] : ['FR0600', 'ISAF'];
  const filed = (await db.query(`SELECT form FROM tax_filings WHERE period=$1 AND form = ANY($2)`, [date.slice(0, 7), forms])).rows.map((r) => r.form);
  if (filed.length) out.push(`${date.slice(0, 7)} ${filed.join(' ir ')} jau pažymėta kaip pateikta – pirmiausia nuimkite pateikimo žymą mokesčių kalendoriuje.`);
  return {invoice: inv, own, blockers: out};
}

/**
 * Delete an invoice outright: the invoice (with its earlier correction documents), its lines, VAT rows and journal
 * entries leave the registers and the ledger; goods come back into (or leave) stock; the document is taken out of
 * the lists. A sales invoice whose number was the last one issued in its series gives the number back, so the
 * numbering has no gap; otherwise the gap is reported. Everything deleted is written to the audit log.
 */
export async function deleteInvoice(pool, user, invoiceId) {
  requireCap(user, 'approve');
  const {allowChange} = await import('../ledger/ledger.mjs');
  const {reconcileStock} = await import('../ledger/stock-cost.mjs');
  const {roleAccounts} = await import('../ledger/ledger.mjs');
  const {audit} = await import('../audit.mjs');
  return tx(pool, async (db) => {
    await db.query('SELECT id FROM invoices WHERE id=$1 FOR UPDATE', [invoiceId]);
    const {invoice: inv, own, blockers} = await deleteBlockers(db, invoiceId);
    if (blockers.length) throw new AppError(409, 'locked', blockers.join(' '));
    const ids = own.map((g) => g.id);
    const lines = (await db.query('SELECT * FROM invoice_lines WHERE invoice_id = ANY($1::bigint[]) ORDER BY invoice_id, line_no', [ids])).rows;
    const vat = (await db.query('SELECT * FROM invoice_vat_rows WHERE invoice_id = ANY($1::bigint[])', [ids])).rows;
    // Entries of the invoice and its corrections, and the stock-cost adjustments booked when they were approved.
    const adj = (await db.query('SELECT id, journal_entry_id FROM stock_cost_adjustments WHERE invoice_id = ANY($1::bigint[])', [ids])).rows;
    const entryIds = [...new Set([...own.map((g) => g.journal_entry_id), ...adj.map((a) => a.journal_entry_id)].filter(Boolean).map(String))];
    const entries = (await db.query(`SELECT e.id, e.entry_date, e.description, (SELECT json_agg(json_build_object('account', l.account_code, 'debit', l.debit, 'credit', l.credit) ORDER BY l.id) FROM journal_lines l WHERE l.entry_id=e.id) AS lines
      FROM journal_entries e WHERE e.id = ANY($1::bigint[])`, [entryIds])).rows;
    const products = [...new Set(lines.map((l) => l.product_id).filter(Boolean).map(String))];
    await allowChange(db);
    await db.query('DELETE FROM stock_cost_adjustments WHERE invoice_id = ANY($1::bigint[])', [ids]);
    await db.query('DELETE FROM invoice_lines WHERE invoice_id = ANY($1::bigint[])', [ids]);
    await db.query('DELETE FROM invoice_vat_rows WHERE invoice_id = ANY($1::bigint[])', [ids]);
    await db.query('DELETE FROM journal_lines WHERE entry_id = ANY($1::bigint[])', [entryIds]);
    await db.query(`DELETE FROM invoices WHERE id = ANY($1::bigint[]) AND doc_type='correction'`, [ids]);
    await db.query('DELETE FROM invoices WHERE id=$1', [inv.id]);
    try { await db.query('DELETE FROM journal_entries WHERE id = ANY($1::bigint[])', [entryIds]); }
    catch (e) { if (e.code === '23503') throw new AppError(409, 'linked', 'Sąskaitos įrašas susietas su kita operacija – pirmiausia atšaukite ją.'); throw e; }
    // The number goes back to the series when it was the last one issued.
    let numberFreed = false, gap = false;
    if (inv.register === 'sales' && inv.workflow === 'generated') {
      const s = (await db.query('SELECT code, next_number, padding FROM document_series WHERE code=$1 FOR UPDATE', [inv.series])).rows[0];
      if (s && /^\d+$/.test(inv.number)) {
        if (Number(s.next_number) - 1 === Number(inv.number)) { await db.query('UPDATE document_series SET next_number = next_number - 1 WHERE code=$1', [s.code]); numberFreed = true; } else gap = true;
      }
    }
    // A supplier's document goes back to the inbox with what was registered, to be corrected and approved again or
    // removed there; an invoice issued here leaves the lists (its files and history stay in the archive).
    let reopened = null;
    const reopen = inv.register === 'purchase' && inv.workflow === 'invoice' && inv.document_id && inv.doc_type !== 'correction';
    await db.query(`UPDATE proposals SET status='rejected', decided_by=$2, decided_at=now(), decision_note='Sąskaita ištrinta' WHERE corrects_invoice_id=$1 AND status='open'`, [inv.id, user.id]);
    if (reopen) {
      const data = (await db.query('SELECT data FROM proposals WHERE id=$1', [inv.proposal_id])).rows[0]?.data;
      if (data) {
        await db.query(`UPDATE documents SET processing_status='needs_review', updated_at=now() WHERE id=$1`, [inv.document_id]);
        await createProposalVersion(db, {documentId: inv.document_id, kind: 'invoice', data: {...data, acknowledgements: {}}, userId: user.id});
        reopened = String(inv.document_id);
      }
    }
    if (inv.document_id && !reopened) {
      await db.query(`UPDATE documents SET archived=true, processing_status='rejected', notes=trim(notes || ' [Sąskaita ištrinta]'), updated_at=now() WHERE id=$1`, [inv.document_id]);
      await db.query(`UPDATE proposals SET status='rejected', decided_by=$2, decided_at=now(), decision_note='Sąskaita ištrinta' WHERE document_id=$1 AND status='open'`, [inv.document_id, user.id]);
    }
    // Stock value of the goods on the invoice follows (perpetual inventory).
    const company = (await db.query('SELECT auto_cogs FROM company_settings WHERE id=1')).rows[0];
    if (company.auto_cogs !== false && products.length) {
      await reconcileStock(db, products, {date: String(inv.issue_date).slice(0, 10), roles: await roleAccounts(db), userId: user.id, invoiceId: null, label: `${inv.series} ${inv.number} (ištrinta)`.trim(), key: `del${inv.id}`});
    }
    await audit(db, {userId: user.id, action: 'invoice.delete', entityType: 'invoice', entityId: inv.id, details: {register: inv.register, docType: inv.doc_type, series: inv.series, number: inv.number, issueDate: String(inv.issue_date).slice(0, 10),
      counterparty: inv.counterparty_snapshot?.name, net: inv.net_total, vat: inv.vat_total, gross: inv.gross_total, annulled: !!inv.annulled_at, numberFreed, gap, reopened,
      lines: lines.map((l) => ({invoiceId: l.invoice_id, description: l.description, quantity: l.quantity, unitPrice: l.unit_price, net: l.net, vat: l.vat, taxCode: l.tax_code, accountCode: l.account_code, productId: l.product_id})), vat, entries}});
    return {ok: true, numberFreed, gap, reopened, number: `${inv.series} ${inv.number}`.trim()};
  });
}
