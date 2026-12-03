// Invoice inbox workflow: processing jobs, versioned proposals, edits, approval, corrections.
import {rateFor} from '../fx/rates.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {AppError, tx} from '../db.mjs';
import {audit} from '../audit.mjs';
import {requireCap} from '../auth/auth.mjs';
import {money, toUnits, fromUnits, divRound} from '../lib/money.mjs';
import {stockPositions, issueCost, reconcileStock} from '../ledger/stock-cost.mjs';
import {postEntry, allowChange, validateLines} from '../ledger/ledger.mjs';
import {extractPdf, extractImage, extractDocx, plainText} from '../extraction/text.mjs';
import {parseInvoice, PROVIDER} from '../extraction/invoice-parser.mjs';
import {addFile, currentOriginal, createDocument, refreshSearch, loadDocumentForUser} from '../vault/documents.mjs';
import {proposalFromExtraction, computeProposal, contentHash, applyClassification, DOC_TYPES, LINE_TYPES, VAT_TREATMENTS, counterpartyKey} from './engine.mjs';
import {loadContext, findCounterparty, findDuplicates} from './context.mjs';
import {normalizeVat, normalizeIban, numberKey} from '../extraction/ids.mjs';
import {enqueue} from '../jobs.mjs';
import {applyLlmSuggestions} from '../extraction/llm.mjs';

const run = promisify(execFile);

const KIND_FOR = {vat_invoice: null, invoice: null, credit_note: 'credit_note', debit_note: null, proforma: 'proforma', contract: 'contract', receipt: 'receipt'};
function docKindFor(data) {
  if (KIND_FOR[data.docType]) return KIND_FOR[data.docType];
  if (data.register === 'sales') return 'sales_invoice';
  if (data.register === 'purchase') return 'purchase_invoice';
  return 'unknown';
}

/** Extract text layer for a stored file. */
export async function extractText(storage, file, config) {
  const dir = await storage.tempDir('ext');
  try {
    const buf = await storage.read(file.storage_key);
    const ext = {'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png'}[file.mime] || 'bin';
    const p = path.join(dir, `in.${ext}`);
    await fs.writeFile(p, buf);
    const opts = {languages: config.ocrLanguages};
    if (file.mime === 'application/pdf') return await extractPdf(p, dir, opts);
    if (file.mime.startsWith('image/')) return await extractImage(p, dir, opts);
    if (file.mime.includes('wordprocessingml')) return await extractDocx(buf);
    throw new AppError(415, 'unsupported', 'Šio failo tipo atpažinti negalima.');
  } finally {
    await fs.rm(dir, {recursive: true, force: true});
  }
}

/** Background job: extract → proposal. Safe to retry: one extraction/proposal per original file version. */
export async function processInvoiceDocument({pool, storage, config, llm}, documentId, {force = false} = {}) {
  const doc = (await pool.query('SELECT * FROM documents WHERE id=$1', [documentId])).rows[0];
  if (!doc) return {skipped: 'missing'};
  const file = await currentOriginal(pool, documentId);
  const existing = (await pool.query('SELECT id FROM extractions WHERE file_id=$1 ORDER BY id DESC LIMIT 1', [file.id])).rows[0];
  if (!force && existing && !['uploaded', 'processing', 'failed'].includes(doc.processing_status)) return {skipped: 'already_extracted'};
  if (doc.processing_status !== 'posted') await pool.query(`UPDATE documents SET processing_status='processing', processing_error=NULL, updated_at=now() WHERE id=$1 AND processing_status IN ('uploaded','processing','failed','needs_review','ready')`, [documentId]);
  const textDoc = await extractText(storage, file, config);
  const result = parseInvoice(textDoc);
  return tx(pool, async (db) => {
    const locked = (await db.query('SELECT * FROM documents WHERE id=$1 FOR UPDATE', [documentId])).rows[0];
    // Previews and page text (derived, separately identifiable from the original).
    const havePreviews = (await db.query(`SELECT page FROM stored_files WHERE derived_from_file_id=$1 AND role='preview'`, [file.id])).rows.map((r) => r.page);
    for (const page of textDoc.pages) {
      if (page.image && !havePreviews.includes(page.page)) {
        await addFile(db, storage, {documentId, buffer: page.image, mime: 'image/png', originalName: `preview-p${page.page}.png`, role: 'preview', page: page.page, derivedFrom: file.id, note: page.method === 'ocr' ? `OCR vaizdas (pasukta ${page.ocr?.rotate || 0}°, ištiesinta)` : 'Peržiūra'});
      }
      await db.query(`INSERT INTO document_pages(document_id, file_id, page, method, text) VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT (file_id, page) DO UPDATE SET text=EXCLUDED.text, method=EXCLUDED.method`, [documentId, file.id, page.page, page.method, page.rows.map((r) => r.text).join('\n')]);
    }
    const layout = textDoc.pages.map((p) => ({page: p.page, method: p.method, rows: p.rows.map((r) => ({text: r.text, bbox: r.bbox || null, source: r.source || null, segments: (r.segments || []).map((s) => ({text: s.text, bbox: s.bbox || null, source: s.source || null}))}))}));
    const ex = (await db.query(`INSERT INTO extractions(document_id, file_id, provider, provider_version, is_demo, result) VALUES ($1,$2,$3,$4,false,$5) RETURNING id`,
      [documentId, file.id, PROVIDER.name, PROVIDER.version, {...result, layout}])).rows[0];
    await refreshSearch(db, documentId);
    const ctx = await loadContext(db);
    const data0 = proposalFromExtraction(result, {...ctx, findCounterparty: () => null});
    const known = data0.counterparty.name ? await findCounterparty(db, data0.counterparty) : null;
    let data = known ? applyClassification({...data0, counterparty: {...data0.counterparty, id: String(known.id)}}, ctx, {force: true}) : data0;
    if (llm?.enabled && data.register) {
      const open = data.lines.map((l, i) => ({...l, i})).filter((l) => l.suggestion?.source === 'none');
      if (open.length) {
        try {
          const items = await llm.classify(open.map((l) => ({description: l.description, unit: l.unit, net: l.sourceNet})), {accounts: ctx.accounts, register: data.register});
          data = applyLlmSuggestions(data, items.map((it) => ({...it, index: open[it.index].i})), llm.name);
        } catch (e) { data.extractionNotes = [...(data.extractionNotes || []), `Kalbos modelio pasiūlymai nepasiekiami: ${e.message}`]; }
      }
    }
    if (locked.processing_status === 'posted') {
      const inv = (await db.query(`SELECT id FROM invoices WHERE document_id=$1 AND doc_type<>'correction' ORDER BY id LIMIT 1`, [documentId])).rows[0];
      const diff = inv ? await differsFromPosted(db, inv.id, data, ctx) : null;
      if (!diff) { await audit(db, {actor: 'system', action: 'document.reextract_no_change', entityType: 'document', entityId: documentId, details: {extractionId: ex.id}}); return {correction: false}; }
      const p = await createProposalVersion(db, {documentId, kind: 'correction', data: {...data, origin: 'correction'}, extractionId: ex.id, correctsInvoiceId: inv.id, fileSha: null});
      await audit(db, {actor: 'system', action: 'proposal.correction_created', entityType: 'proposal', entityId: p.id, details: {invoiceId: inv.id, differences: diff}});
      return {correction: true, proposalId: p.id};
    }
    const p = await createProposalVersion(db, {documentId, kind: 'invoice', data: {...data, origin: 'extraction'}, extractionId: ex.id, fileSha: file.sha256});
    await db.query('UPDATE documents SET kind=$2, title=COALESCE(NULLIF(title,\'\'), $3), reference_number=$4, issue_date=$5, updated_at=now() WHERE id=$1',
      [documentId, docKindFor(data), `${data.counterparty.name || 'Dokumentas'} ${[data.series, data.number].filter(Boolean).join(' ')}`.trim(), [data.series, data.number].filter(Boolean).join(' '), /^\d{4}-\d{2}-\d{2}$/.test(data.issueDate) ? data.issueDate : null]);
    await audit(db, {actor: 'system', action: 'document.extracted', entityType: 'document', entityId: documentId, details: {extractionId: ex.id, provider: PROVIDER.name, pages: textDoc.pages.length, methods: [...new Set(textDoc.pages.map((x) => x.method))], proposalId: p.id, blocking: p.blocking}});
    return {proposalId: p.id, blocking: p.blocking};
  });
}

async function differsFromPosted(db, invoiceId, data, ctx) {
  const inv = (await db.query('SELECT * FROM invoices WHERE id=$1', [invoiceId])).rows[0];
  const c = computeProposal(data, {...ctx, duplicates: {}});
  const diffs = [];
  if (!money.eq(inv.net_total, c.computed.net || '0')) diffs.push(`suma be PVM ${inv.net_total} → ${c.computed.net}`);
  if (!money.eq(inv.vat_total, c.computed.vat || '0')) diffs.push(`PVM ${inv.vat_total} → ${c.computed.vat}`);
  if (inv.issue_date !== data.issueDate) diffs.push(`data ${inv.issue_date} → ${data.issueDate}`);
  if (numberKey(inv.series, inv.number) !== numberKey(data.series, data.number)) diffs.push(`numeris ${inv.series} ${inv.number} → ${data.series} ${data.number}`);
  return diffs.length ? diffs : null;
}

/** Insert a new proposal version (superseding the open one) with server-computed validation. */
export async function createProposalVersion(db, {documentId = null, externalOrderId = null, kind, data, userId = null, extractionId = null, correctsInvoiceId = null, fileSha}) {
  const ctx = await loadContext(db);
  data = await withFxRate(db, data);
  const first = computeProposal(data, {...ctx, duplicates: {}});
  if (fileSha === undefined && documentId) fileSha = (await currentOriginal(db, documentId))?.sha256;
  const duplicates = kind === 'correction' ? {} : await findDuplicates(db, {data, computed: first.computed, documentId, fileSha});
  const related = data.relatedDocument && !data.relatedInvoiceId && data.register ? await findRelatedInvoice(db, data) : null;
  if (related) data = {...data, relatedInvoiceId: String(related.id)};
  const {computed, issues, blocking} = computeProposal(data, {...ctx, duplicates});
  if (kind === 'correction') issues.push({level: 'info', field: 'kind', code: 'correction', message: data.register === 'sales' && correctsInvoiceId
    ? 'Taisoma jau užregistruota sąskaita: patvirtinus pakeitimai bus išsaugoti toje pačioje sąskaitoje (tas pats numeris, tas pats didžiosios knygos įrašas), o ankstesnis turinys liks audito žurnale.'
    : 'Tai koregavimo pasiūlymas jau užregistruotam dokumentui: patvirtinus bus užregistruotas skirtumas, originalus įrašas nekeičiamas.'});
  const where = documentId ? 'document_id=$1' : 'external_order_id=$1';
  const key = documentId || externalOrderId;
  const prev = (await db.query(`SELECT max(version) AS v FROM proposals WHERE ${where}`, [key])).rows[0];
  await db.query(`UPDATE proposals SET status='superseded' WHERE ${where} AND status='open'`, [key]);
  const r = await db.query(`INSERT INTO proposals(document_id, external_order_id, kind, version, extraction_id, corrects_invoice_id, data, validation, blocking, content_hash, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
  [documentId, externalOrderId, kind, Number(prev.v || 0) + 1, extractionId, correctsInvoiceId, data, {issues, computed}, blocking, contentHash(data), userId]);
  if (documentId) await db.query(`UPDATE documents SET processing_status=$2, updated_at=now() WHERE id=$1 AND processing_status<>'posted'`, [documentId, blocking ? 'needs_review' : 'ready']);
  return r.rows[0];
}

/** Foreign-currency documents: the rate of the VAT point / issue date from the rates table (fetched from LB if missing). */
async function withFxRate(db, data) {
  if (!data?.currency || data.currency === 'EUR') return data.fxRate ? {...data, fxRate: '', fxRateDate: '', fxRateSource: ''} : data;
  if (data.fxRateSource === 'manual' && Number(data.fxRate) > 0) return data;
  const date = data.vatPointDate || data.issueDate;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return data;
  const r = await rateFor(db, data.currency, date);
  return r ? {...data, fxRate: r.rate, fxRateDate: r.date, fxRateSource: r.source === 'manual' ? 'table' : 'LB'} : {...data, fxRate: '', fxRateDate: '', fxRateSource: ''};
}

async function findRelatedInvoice(db, data) {
  const m = /([A-Z]{1,10})?[\s-]*([A-Z0-9][A-Z0-9\-\/]*)$/i.exec(String(data.relatedDocument).trim());
  if (!m) return null;
  const keys = [numberKey('', data.relatedDocument), numberKey(m[1] || '', m[2])];
  const cpKey = computeKeyForRelated(data);
  return (await db.query(`SELECT id FROM invoices WHERE register=$1 AND number_key = ANY($2) AND counterparty_key=$3 AND doc_type IN ('vat_invoice','invoice') LIMIT 1`, [data.register, keys, cpKey])).rows[0] || null;
}
function computeKeyForRelated(data) {
  if (data.register === 'sales') return 'own';
  const c = data.counterparty || {};
  return c.companyCode ? `code:${c.companyCode}` : c.vatCode ? `vat:${normalizeVat(c.vatCode)}` : `name:${String(c.name || '').toLowerCase()}`;
}

// ------------------------------------------------------------------ editing
const str = (v, n = 300) => (v === null || v === undefined ? '' : String(v).slice(0, n));
const amt = (v) => { const s = str(v, 30).trim().replace(',', '.'); return s; };

function sanitizeData(input, prev) {
  const d = input || {};
  const lines = Array.isArray(d.lines) ? d.lines.slice(0, 500) : [];
  const out = {
    docType: DOC_TYPES.includes(d.docType) ? d.docType : prev.docType,
    register: ['purchase', 'sales'].includes(d.register) ? d.register : null,
    registerReason: prev.registerReason,
    series: str(d.series, 20).toUpperCase(), number: str(d.number, 60), issueDate: str(d.issueDate, 10), dueDate: str(d.dueDate, 10), vatPointDate: str(d.vatPointDate, 10),
    currency: str(d.currency, 3).toUpperCase(),
    // Exchange rate (units of the currency per 1 EUR). A rate typed by the user is kept; otherwise it follows the date.
    fxRate: /^\d+([.,]\d{1,6})?$/.test(str(d.fxRate, 20)) ? str(d.fxRate, 20).replace(',', '.') : '', fxRateDate: str(d.fxRateDate, 10),
    fxRateSource: d.fxRateSource === 'manual' || (d.fxRate && String(d.fxRate) !== String(prev.fxRate || '')) ? 'manual' : (prev.fxRateSource || ''),
    counterparty: {id: d.counterparty?.id ? String(d.counterparty.id) : null, name: str(d.counterparty?.name), companyCode: str(d.counterparty?.companyCode, 20).replace(/\s/g, ''), vatCode: normalizeVat(str(d.counterparty?.vatCode, 20)), address: str(d.counterparty?.address), country: str(d.counterparty?.country || 'LT', 2).toUpperCase(), iban: normalizeIban(str(d.counterparty?.iban, 40))},
    paymentReference: str(d.paymentReference), orderReference: str(d.orderReference), relatedDocument: str(d.relatedDocument), relatedInvoiceId: d.relatedInvoiceId ? String(d.relatedInvoiceId) : null,
    lines: lines.map((l, i) => {
      const old = prev.lines?.[i] || {};
      const accountChanged = l.accountCode !== old.accountCode || l.lineType !== old.lineType || l.vatTreatment !== old.vatTreatment;
      return {
        description: str(l.description, 500), sku: str(l.sku, 60), quantity: amt(l.quantity), unit: str(l.unit, 20), unitPrice: amt(l.unitPrice), discount: amt(l.discount || '0'),
        sourceNet: amt(l.sourceNet), vatRate: amt(l.vatRate), taxCode: str(l.taxCode, 10), accountCode: str(l.accountCode, 8),
        lineType: LINE_TYPES.includes(l.lineType) ? l.lineType : '', vatTreatment: VAT_TREATMENTS.includes(l.vatTreatment) ? l.vatTreatment : '',
        productId: l.productId ? String(l.productId) : null,
        // "Nauja prekės kortelė" ticked on the review screen: the card is created when the document is approved.
        newProduct: !l.productId && l.newProduct === true,
        // Stable line identity: edits, flags and provenance follow the line even when another line is deleted.
        lineId: str(l.lineId, 24) || old.lineId || `n${Date.now().toString(36)}${i}`,
        // A tax code chosen by the user stays until the rate changes again.
        userTax: !!((l.taxCode && l.taxCode !== (old.taxCode || '')) || (old.userTax && l.vatRate === old.vatRate && l.taxCode === old.taxCode)),
        userClassified: !!(old.userClassified || (accountChanged && l.accountCode)),
        suggestion: accountChanged && l.accountCode ? {source: 'manual', explanation: 'Pasirinkta naudotojo.'} : old.suggestion || null,
        sourceRef: old.sourceRef || null,
      };
    }),
    sourceTotals: {net: amt(d.sourceTotals?.net), vat: amt(d.sourceTotals?.vat), gross: amt(d.sourceTotals?.gross), vatByRate: (d.sourceTotals?.vatByRate || []).slice(0, 10).map((r) => ({rate: amt(r.rate), amount: amt(r.amount)}))},
    acknowledgements: Object.fromEntries(Object.entries(d.acknowledgements || {}).filter(([k, v]) => /^(dup:\d+|near:\d+|splitReviewed)$/.test(k) && v === true).map(([k]) => [k, true])),
    confirmations: Object.fromEntries(Object.entries(d.confirmations || {}).filter(([k, v]) => /^[a-zA-Z0-9_.]{1,80}$/.test(k) && v === true).map(([k]) => [k, true])),
    provenance: prev.provenance || {}, splitHint: prev.splitHint || null, extractionNotes: prev.extractionNotes || [],
    origin: prev.origin, storeId: prev.storeId, externalOrderId: prev.externalOrderId,
    // Set when the draft was made (an invoice issued here and its series, annulment, PDF); not changed by editing.
    issueHere: prev.issueHere, seriesCode: prev.seriesCode, annul: prev.annul, generatePdf: prev.generatePdf,
    notes: d.notes !== undefined ? str(d.notes, 1000) : prev.notes,
  };
  for (const k of ['issueHere', 'seriesCode', 'annul', 'generatePdf', 'notes']) if (out[k] === undefined) delete out[k];
  for (const k of ['sourceTotals.net', 'sourceTotals.vat', 'sourceTotals.gross']) if (!/^(-?\d+(\.\d{1,2})?)?$/.test(k.split('.').reduce((o, p) => o?.[p], out) || '')) throw new AppError(400, 'bad_amount', `Netinkama suma: ${k}`);
  return out;
}

/**
 * The previous data aligned to the incoming lines by lineId: prev.lines[i] is the old version of incoming line i
 * (or {} for a new line) and line provenance keys are renumbered, so deleting or reordering lines never moves one
 * line's flags, corrections or OCR status onto another. Lines without an id (older proposals) align by position.
 */
export function alignPrev(prev, inLines) {
  const old = prev.lines || [];
  const byId = new Map(old.map((l, i) => [l.lineId, i]).filter(([k]) => k));
  const map = (inLines || []).map((l, i) => (l?.lineId ? (byId.has(l.lineId) ? byId.get(l.lineId) : -1) : (i < old.length && !old[i]?.lineId ? i : -1)));
  const provenance = {};
  for (const [k, v] of Object.entries(prev.provenance || {})) {
    const m = /^lines\.(\d+)\.(.+)$/.exec(k);
    if (!m) { provenance[k] = v; continue; }
    const n = map.indexOf(Number(m[1]));
    if (n >= 0) provenance[`lines.${n}.${m[2]}`] = v;
  }
  return {...prev, lines: map.map((j) => (j >= 0 ? old[j] : {})), provenance};
}

/** Mark provenance for every changed field; the extracted value is preserved. */
function trackCorrections(prev, next, user, now) {
  const prov = {...(next.provenance || {})};
  const get = (o, p) => p.split('.').reduce((x, k) => (x === undefined || x === null ? undefined : x[k]), o);
  const paths = new Set(Object.keys(prov));
  for (const k of ['docType', 'register', 'series', 'number', 'issueDate', 'dueDate', 'currency', 'paymentReference', 'orderReference', 'relatedDocument', 'sourceTotals.net', 'sourceTotals.vat', 'sourceTotals.gross']) paths.add(k);
  for (const k of ['name', 'companyCode', 'vatCode', 'address', 'iban']) paths.add(`counterparty.${k}`);
  next.lines.forEach((_, i) => ['description', 'quantity', 'unitPrice', 'discount', 'vatRate', 'sourceNet', 'accountCode', 'taxCode', 'vatTreatment'].forEach((k) => paths.add(`lines.${i}.${k}`)));
  (next.sourceTotals.vatByRate || []).forEach((_, i) => paths.add(`sourceTotals.vatByRate.${i}.amount`));
  for (const p of paths) {
    const before = get(prev, p), after = get(next, p);
    if (String(before ?? '') !== String(after ?? '')) {
      prov[p] = {...(prov[p] || {}), corrected: {by: user.id, byName: user.name || user.email, at: now, from: before ?? null, to: after ?? null}};
    }
  }
  // Line-level net provenance follows sourceNet edits.
  return prov;
}

export async function editProposal(pool, user, proposalId, {contentHash: baseHash, data}) {
  requireCap(user, 'write');
  return tx(pool, async (db) => {
    const p = (await db.query('SELECT * FROM proposals WHERE id=$1 FOR UPDATE', [proposalId])).rows[0];
    if (!p) throw new AppError(404, 'not_found', 'Pasiūlymas nerastas.');
    if (p.document_id) await loadDocumentForUser(db, user, p.document_id);
    if (p.status !== 'open') throw new AppError(409, 'stale', 'Pasiūlymas jau pasikeitė arba užbaigtas. Atnaujinkite puslapį.');
    if (p.content_hash !== baseHash) throw new AppError(409, 'stale', 'Pasiūlymą ką tik pakeitė kitas veiksmas. Atnaujinkite ir pakartokite.');
    const prev = alignPrev(p.data, data?.lines);
    let next = sanitizeData(data, prev);
    next.provenance = trackCorrections(prev, next, user, new Date().toISOString());
    const ctx = await loadContext(db);
    if (next.register !== p.data.register) next.lines = next.lines.map((l) => ({...l, userClassified: false, taxCode: ''}));
    if (next.issueDate !== p.data.issueDate) next.lines = next.lines.map((l) => ({...l, taxCode: l.taxCode && !String(l.taxCode).startsWith('PVM') ? l.taxCode : ''}));
    next.lines = next.lines.map((l, i) => {
      const o = prev.lines?.[i];
      return (!o?.description && !o?.lineId || o.vatRate !== l.vatRate) && !l.userTax ? {...l, taxCode: ''} : l;
    });
    if (next.counterparty.id) {
      const cp = (await db.query('SELECT id FROM counterparties WHERE id=$1', [next.counterparty.id])).rows[0];
      if (!cp) next.counterparty.id = null;
    } else if (next.counterparty.name) {
      const known = await findCounterparty(db, next.counterparty);
      if (known) next.counterparty.id = String(known.id);
    }
    next = applyClassification(next, ctx);
    const created = await createProposalVersion(db, {documentId: p.document_id, externalOrderId: p.external_order_id, kind: p.kind, data: next, userId: user.id, extractionId: p.extraction_id, correctsInvoiceId: p.corrects_invoice_id});
    await audit(db, {userId: user.id, action: 'proposal.edit', entityType: 'proposal', entityId: created.id, details: {previousId: p.id, version: created.version, documentId: p.document_id}});
    return created;
  });
}

export async function rejectProposal(pool, user, proposalId, {contentHash: hash, reason = ''}) {
  requireCap(user, 'approve');
  return tx(pool, async (db) => {
    const p = (await db.query('SELECT * FROM proposals WHERE id=$1 FOR UPDATE', [proposalId])).rows[0];
    if (!p) throw new AppError(404, 'not_found', 'Pasiūlymas nerastas.');
    if (p.document_id) await loadDocumentForUser(db, user, p.document_id);
    if (p.status !== 'open' || p.content_hash !== hash) throw new AppError(409, 'stale', 'Pasiūlymas pasikeitė. Atnaujinkite puslapį.');
    await db.query(`UPDATE proposals SET status='rejected', decided_by=$2, decided_at=now(), decision_note=$3 WHERE id=$1`, [p.id, user.id, str(reason, 500)]);
    if (p.document_id && p.kind !== 'correction') await db.query(`UPDATE documents SET processing_status='rejected', updated_at=now() WHERE id=$1`, [p.document_id]);
    // A correction that is dropped leaves the posted invoice as it was.
    if (p.document_id && p.kind === 'correction') await db.query(`UPDATE documents SET processing_status='posted', updated_at=now() WHERE id=$1 AND EXISTS (SELECT 1 FROM invoices WHERE document_id=$1)`, [p.document_id]);
    if (p.external_order_id) await db.query(`UPDATE external_orders SET state='ignored', state_note=$2, updated_at=now() WHERE id=$1`, [p.external_order_id, `Atmesta: ${str(reason, 200)}`]);
    await audit(db, {userId: user.id, action: 'proposal.reject', entityType: 'proposal', entityId: p.id, details: {reason: str(reason, 500), documentId: p.document_id}});
    return {ok: true};
  });
}

// ------------------------------------------------------------------ approval
/**
 * Approve exactly the reviewed proposal version. One database transaction records the
 * counterparty, register rows, VAT rows and journal entry. Repeated calls are idempotent.
 */
export async function approveProposal(pool, user, proposalId, {contentHash: hash}) {
  requireCap(user, 'approve');
  return tx(pool, async (db) => {
    const p = (await db.query('SELECT * FROM proposals WHERE id=$1 FOR UPDATE', [proposalId])).rows[0];
    if (!p) throw new AppError(404, 'not_found', 'Pasiūlymas nerastas.');
    if (p.document_id) await loadDocumentForUser(db, user, p.document_id);
    if (p.status === 'approved') {
      const inv = (await db.query('SELECT id FROM invoices WHERE proposal_id=$1', [p.id])).rows[0];
      return {alreadyApproved: true, invoiceId: inv?.id || null};
    }
    if (p.status !== 'open') throw new AppError(409, 'stale', 'Ši pasiūlymo versija nebegalioja (buvo pakeista arba atmesta). Peržiūrėkite naujausią versiją.');
    if (p.content_hash !== hash) throw new AppError(409, 'stale', 'Peržiūrėta versija nesutampa su dabartine. Peržiūrėkite iš naujo.');
    // Recompute inside the transaction against current state (locks, duplicates, rules).
    const ctx = await loadContext(db);
    const data = p.data;
    // Annulment (a correction to zero): no lines to validate, every posted amount of the invoice is reversed.
    const annul = p.kind === 'correction' && data.annul === true;
    const first = annul ? null : computeProposal(data, {...ctx, duplicates: {}});
    const fileSha = p.document_id ? (await currentOriginal(db, p.document_id))?.sha256 : null;
    const duplicates = p.kind === 'correction' ? {} : await findDuplicates(db, {data, computed: first.computed, documentId: p.document_id, fileSha});
    const {computed, issues, blocking} = annul
      ? {computed: {lines: [], vatGroups: [], net: '0.00', vat: '0.00', gross: '0.00', deductibleVat: '0.00', entries: [], fx: null, numberKey: numberKey(data.series, data.number), counterpartyKey: counterpartyKey(data)}, issues: [], blocking: false}
      : computeProposal(data, {...ctx, duplicates});
    if (blocking) throw new AppError(422, 'validation', 'Pasiūlymas turi neišspręstų klaidų.', {issues: issues.filter((i) => i.level === 'error')});
    const company = ctx.company;
    // A sales invoice issued here is corrected only while nothing depends on it, checked again at approval (it may
    // have been paid or its VAT return filed since the correction was opened); buyer, dates and currency stay as issued.
    if (p.kind === 'correction' && data.register === 'sales' && p.corrects_invoice_id) {
      await db.query('SELECT id FROM invoices WHERE id=$1 FOR UPDATE', [p.corrects_invoice_id]);
      const {changeBlockers} = await import('../sales/edit.mjs');
      const {invoice: orig, blockers} = await changeBlockers(db, p.corrects_invoice_id);
      if (blockers.length) throw new AppError(409, 'locked', blockers.join(' '));
      const d10 = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : '');
      const changed = [];
      void d10; // the buyer and the dates may be corrected on the invoice itself; its number and currency stay as issued
      if ((data.currency || 'EUR') !== orig.currency) changed.push('valiutą');
      if (`${data.series || ''} ${data.number || ''}`.trim() !== `${orig.series} ${orig.number}`.trim()) changed.push('numerį');
      if (changed.length) throw new AppError(422, 'locked_fields', `Taisant sąskaitą negalima keisti: ${changed.join(', ')}. Anuliuokite ją ir išrašykite naują.`);
    }
    // Counterparty record (created on approval, never from AI alone).
    let cpId = data.counterparty.id;
    if (!cpId) {
      const c = data.counterparty;
      const ins = await db.query(`INSERT INTO counterparties(name, company_code, vat_code, address, country, iban, is_supplier, is_customer)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (company_code) WHERE company_code <> '' DO UPDATE SET name=counterparties.name RETURNING id`,
      [c.name, c.companyCode || '', c.vatCode || '', c.address || '', c.country || 'LT', c.iban || '', data.register === 'purchase', data.register === 'sales']);
      cpId = ins.rows[0].id;
      await audit(db, {userId: user.id, action: 'counterparty.create', entityType: 'counterparty', entityId: cpId, details: {fromProposal: p.id}});
    } else {
      await db.query(`UPDATE counterparties SET is_supplier = is_supplier OR $2, is_customer = is_customer OR $3 WHERE id=$1`, [cpId, data.register === 'purchase', data.register === 'sales']);
    }
    // Product cards asked for on the review screen: one per name, created now (a card with the same name is reused), so
    // that the goods come into stock and their cost follows them when they are sold.
    const newCards = new Map();
    for (const l of data.lines || []) {
      if (l.productId || !l.newProduct || !String(l.description || '').trim()) continue;
      const name = String(l.description).trim().slice(0, 300), key = name.toLowerCase();
      if (!newCards.has(key)) {
        let id = (await db.query('SELECT id FROM products WHERE lower(name)=lower($1) AND active ORDER BY id LIMIT 1', [name])).rows[0]?.id;
        if (!id) {
          const service = ['service', 'revenue_services'].includes(l.lineType);
          const sku = l.sku && !(await db.query('SELECT 1 FROM products WHERE sku=$1', [l.sku])).rowCount ? l.sku : '';
          const price = !data.currency || data.currency === 'EUR' ? (/^\d+(\.\d+)?$/.test(String(l.unitPrice || '')) ? l.unitPrice : null) : null;
          const taxCode = ctx.taxCodes.some((t) => t.code === l.taxCode) ? l.taxCode : 'PVM1';
          id = (await db.query(`INSERT INTO products(name, sku, kind, unit, tax_code, purchase_price, unit_price, expense_account, revenue_account, supplier_id, track_stock)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
          [name, sku, service ? 'service' : 'goods', l.unit || 'vnt.', taxCode, data.register === 'purchase' ? price : null, data.register === 'sales' ? price : null,
            data.register === 'purchase' && ctx.accounts.has(l.accountCode) ? l.accountCode : null, data.register === 'sales' && ctx.accounts.has(l.accountCode) ? l.accountCode : null,
            data.register === 'purchase' ? cpId : null, !service])).rows[0].id;
          await audit(db, {userId: user.id, action: 'product.create', entityType: 'product', entityId: id, details: {fromProposal: p.id, name}});
        }
        newCards.set(key, String(id));
      }
      l.productId = newCards.get(key);
    }
    // Numbering for invoices issued in this application (unique under concurrency: row lock + unique index).
    let series = data.series || '', number = data.number;
    const issuedHere = !!data.issueHere && data.register === 'sales' && ['manual_invoice', 'credit_note', 'invoice'].includes(p.kind);
    if (issuedHere) {
      const seriesCode = data.seriesCode;
      const s = (await db.query(`UPDATE document_series SET next_number = next_number + 1 WHERE code=$1 AND active RETURNING next_number - 1 AS n, padding, code`, [seriesCode])).rows[0];
      if (!s) throw new AppError(422, 'series', 'Dokumentų serija nerasta arba neaktyvi.');
      series = s.code; number = String(s.n).padStart(s.padding, '0');
    }
    const invoiceId = (await db.query(`SELECT nextval('invoices_id_seq') AS id`)).rows[0].id;
    let documentId = p.document_id;
    if (!documentId && issuedHere) {
      documentId = (await createDocument(db, {kind: 'generated_invoice', title: `Pardavimo sąskaita ${series} ${number} – ${data.counterparty.name}`, workflow: 'generated', processing_status: 'posted'}, user.id)).id;
    }
    const docType = p.kind === 'correction' ? 'correction' : data.docType;
    // Foreign currency: lines, VAT rows, totals and the entry are in EUR (computed.fx); the invoice keeps the rate and its own amounts.
    const fx = computed.fx || null;
    const eurPrice = (v, scale) => fromUnits(divRound(toUnits(v || '0', scale) * 1000000n, toUnits(String(fx.rate), 6)), scale);
    let lines = computed.lines.map((cl) => {
      const base = {...data.lines[cl.index], ...cl};
      if (!fx) return base;
      const e = fx.lines.find((x) => x.index === cl.index);
      return {...base, net: e.net, vat: e.vat, gross: e.gross, unitPrice: eurPrice(base.unitPrice, 4), discount: eurPrice(base.discount, 2)};
    });
    let totals = fx ? {net: fx.net, vat: fx.vat, gross: fx.gross, deductible: fx.deductibleVat} : {net: computed.net, vat: computed.vat, gross: computed.gross, deductible: computed.deductibleVat};
    let orig = fx ? {net: computed.net, vat: computed.vat, gross: computed.gross} : null;
    if (fx && p.kind === 'correction') {
      const g = (await db.query(`SELECT coalesce(sum(orig_net),0) AS n, coalesce(sum(orig_vat),0) AS v, coalesce(sum(orig_gross),0) AS g FROM invoices WHERE id=$1 OR (related_invoice_id=$1 AND doc_type='correction')`, [p.corrects_invoice_id])).rows[0];
      orig = {net: money.sub(orig.net, g.n), vat: money.sub(orig.vat, g.v), gross: money.sub(orig.gross, g.g)};
    }
    let vatRows = (fx ? fx.vatGroups : computed.vatGroups).map((g) => ({taxCode: g.taxCode, isafCode: g.isafCode, rate: g.taxCode === 'BE_PVM' ? null : g.rate, taxable: g.taxable, vat: g.vat,
      deductible: data.register === 'purchase' ? money.sum(lines.filter((l) => l.taxCode === g.taxCode && l.vatTreatment === 'deductible').map((l) => l.vat)) : '0.00'}));
    let entryLines = computed.entries.map((e) => ({account: e.account, debit: e.debit, credit: e.credit, counterpartyId: e.counterparty ? cpId : null, description: `${series} ${number}`.trim()}));
    let relatedId = data.relatedInvoiceId || null;
    let numberKeyValue = computed.numberKey;
    // A sales invoice issued here is corrected (or annulled) on its own row: same invoice, same journal entry.
    if (p.kind === 'correction' && data.register === 'sales' && p.corrects_invoice_id) {
      return correctInPlace(db, {p, data, annul, lines, totals, vatRows, entryLines, cpId, ctx, company, user, computed, newCards});
    }
    // Cost of sales with the sale (perpetual inventory): goods lines take the product's weighted average cost on the
    // invoice date; a credit note returns the goods at the cost of the original sale. D cost of sales / K inventory.
    // A correction reverses the cost of the old lines (in the delta below) and books the cost of the new ones.
    // A sale (or a correction) in a month whose cost of sales was already confirmed by a monthly entry: its cost is
    // booked now (for a correction also the old lines'), so the confirmed month stays right.
    const monthConfirmed = data.register === 'sales' && (await db.query(`SELECT 1 FROM cogs_periods c WHERE c.period=$1
      AND (c.journal_entry_id IS NULL OR NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reverses_entry_id=c.journal_entry_id))`, [String(data.issueDate).slice(0, 7)])).rowCount > 0;
    const cogs = data.register === 'sales' && (company.auto_cogs !== false || monthConfirmed) ? await saleCost(db, data, lines, ctx.roles, p.kind === 'correction' ? {root: p.corrects_invoice_id, addBack: true} : {root: data.relatedInvoiceId}) : null;
    const costLabel = `${series} ${number} savikaina`.trim();
    const costSide = (account, v, debitWhenPositive) => { const pos = money.sign(v) > 0 === debitWhenPositive, amt = money.abs(v); return {account, debit: pos ? amt : '0', credit: pos ? '0' : amt, counterpartyId: null, description: costLabel}; };
    if (cogs?.total && !money.isZero(cogs.total)) {
      entryLines.push(costSide(ctx.roles.cogs || '6000', cogs.total, true));
      for (const [account, v] of cogs.byAccount) if (!money.isZero(v)) entryLines.push(costSide(account, v, false)); // credited where the goods are kept (204, 203, 201…)
    }
    if (p.kind === 'correction') {
      const delta = await correctionDelta(db, p.corrects_invoice_id, {lines, totals, vatRows, entryLines});
      ({lines, totals, vatRows, entryLines} = delta);
      if (monthConfirmed && company.auto_cogs === false) {
        // Old lines costed by the monthly entry (no cost on the line): their cost goes back now.
        const old = lines.filter((l) => l.cogsAmount === null && l.productId && l.lineType === 'revenue_goods' && money.sign(l.quantity) < 0);
        const back = old.length ? await saleCost(db, {...data, relatedInvoiceId: null}, old, ctx.roles, {root: p.corrects_invoice_id}) : null;
        if (back) {
          for (const [l, v] of back.byLine) l.cogsAmount = v;
          if (!money.isZero(back.total)) {
            entryLines.push(costSide(ctx.roles.cogs || '6000', back.total, true));
            for (const [account, v] of back.byAccount) if (!money.isZero(v)) entryLines.push(costSide(account, v, false));
          }
        }
      }
      relatedId = p.corrects_invoice_id;
      const n = (await db.query(`SELECT count(*) AS n FROM invoices WHERE related_invoice_id=$1 AND doc_type='correction'`, [relatedId])).rows[0].n;
      numberKeyValue = `${computed.numberKey}K${Number(n) + 1}`;
      if (!entryLines.length) {
        // Nothing to post: allowed when something printed on the invoice changes (due date, notes, line wording).
        const prev = (await db.query(`SELECT p.data FROM invoices i JOIN proposals p ON p.id=i.proposal_id WHERE i.id=$1 OR (i.related_invoice_id=$1 AND i.doc_type='correction') ORDER BY i.id DESC LIMIT 1`, [relatedId])).rows[0]?.data || {};
        const shown = (d) => JSON.stringify([d.dueDate || '', d.notes || '', d.paymentReference || '', d.orderReference || '', (d.lines || []).map((l) => [l.description, l.sku || '', String(Number(l.quantity || 0)), l.unit || '', String(Number(l.unitPrice || 0)), l.taxCode || ''])]);
        if (shown(prev) === shown(data)) throw new AppError(422, 'no_change', 'Koregavimas nieko nekeičia.');
      }
    }
    const entry = p.kind === 'correction' && !entryLines.length ? {id: null} : await postEntry(db, {
      date: data.issueDate, description: `${data.register === 'sales' ? 'Pardavimas' : 'Pirkimas'} ${series} ${number} – ${data.counterparty.name}${p.kind === 'correction' ? ' (koregavimas)' : ''}`,
      sourceType: 'invoice', sourceId: invoiceId, idempotencyKey: `proposal:${p.id}`, userId: user.id, lines: entryLines,
    });
    const cpSnapshot = {...data.counterparty, id: String(cpId)};
    const companySnapshot = {name: company.name, companyCode: company.company_code, vatCode: company.vat_code, address: company.address, vatRegistered: company.vat_registered};
    const external = p.external_order_id ? (await db.query('SELECT store_id FROM external_orders WHERE id=$1', [p.external_order_id])).rows[0] : null;
    await db.query(`INSERT INTO invoices(id, register, doc_type, series, number, number_key, issue_date, vat_point_date, due_date, currency, counterparty_id, counterparty_key,
        counterparty_snapshot, company_snapshot, net_total, vat_total, gross_total, deductible_vat, document_id, proposal_id, journal_entry_id, related_invoice_id,
        store_id, external_order_id, order_reference, payment_reference, approved_by, fx_rate, fx_date, orig_net, orig_vat, orig_gross)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32)`,
    [invoiceId, data.register, docType, series, number, issuedHere ? numberKey(series, number) : numberKeyValue, data.issueDate, data.vatPointDate || null, data.dueDate || null, data.currency,
      cpId, computed.counterpartyKey, cpSnapshot, companySnapshot, totals.net, totals.vat, totals.gross, totals.deductible, documentId, p.id, entry.id, relatedId,
      external?.store_id || null, p.external_order_id, data.orderReference || '', data.paymentReference || '', user.id,
      fx ? fx.rate : null, fx ? (data.fxRateDate || data.vatPointDate || data.issueDate) : null, orig?.net ?? null, orig?.vat ?? null, orig?.gross ?? null]);
    let n = 0;
    for (const l of lines) {
      n++;
      await db.query(`INSERT INTO invoice_lines(invoice_id, line_no, description, sku, product_id, quantity, unit, unit_price, discount, net, tax_code, vat_rate, vat, gross, account_code, line_type, vat_treatment, rule_id, cogs_amount)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
      [invoiceId, n, l.description, l.sku || '', l.productId || null, l.quantity, l.unit || '', l.unitPrice, money.norm(l.discount || '0'), l.net, l.taxCode, l.rate ?? '0', l.vat, l.gross, l.accountCode, l.lineType, l.vatTreatment, l.suggestion?.source === 'rule' ? l.suggestion.ruleId : null,
        cogs?.byLine.get(l) ?? l.cogsAmount ?? null]);
    }
    for (const v of vatRows) {
      await db.query(`INSERT INTO invoice_vat_rows(invoice_id, tax_code, isaf_code, rate, taxable, vat, deductible_vat) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [invoiceId, v.taxCode, v.isafCode || '', v.rate, v.taxable, v.vat, v.deductible]);
    }
    // Perpetual inventory: the inventory account of the goods on this invoice follows their stock value (a purchase
    // entered later with an earlier date re-prices what was sold after it; the difference goes to cost of sales).
    const stockAdjustments = company.auto_cogs !== false ? await reconcileStock(db, lines.filter((l) => l.productId).map((l) => l.productId),
      {date: data.issueDate, roles: ctx.roles, userId: user.id, invoiceId, label: `${series} ${number}`.trim()}) : [];
    await db.query(`UPDATE proposals SET status='approved', decided_by=$2, decided_at=now() WHERE id=$1`, [p.id, user.id]);
    if (p.document_id) {
      await db.query(`UPDATE documents SET processing_status='posted', kind=CASE WHEN kind IN ('unknown','purchase_invoice','sales_invoice','credit_note','generated_invoice') THEN $2 ELSE kind END,
        counterparty_id=$3, reference_number=$4, issue_date=$5, updated_at=now() WHERE id=$1`, [p.document_id, p.kind === 'correction' && data.register !== 'sales' ? 'purchase_invoice' : p.kind === 'correction' ? 'generated_invoice' : docKindFor(data), cpId, `${series} ${number}`.trim(), data.issueDate]);
      await refreshSearch(db, p.document_id);
    }
    if (issuedHere || data.generatePdf) await enqueue(db, 'render_invoice_pdf', {invoiceId: String(invoiceId)}, {idempotencyKey: `pdf:${invoiceId}`});
    // A corrected sales invoice issued here gets a new PDF version with the corrected content (same number).
    if (p.kind === 'correction' && data.register === 'sales') await enqueue(db, 'render_invoice_pdf', {invoiceId: String(relatedId), correctionId: String(invoiceId)}, {idempotencyKey: `pdf:${relatedId}:c${invoiceId}`});
    if (p.external_order_id) await db.query(`UPDATE external_orders SET state='posted', invoice_id=COALESCE(invoice_id,$2), updated_at=now() WHERE id=$1`, [p.external_order_id, invoiceId]);
    await audit(db, {userId: user.id, action: 'proposal.approve', entityType: 'proposal', entityId: p.id, details: {invoiceId, journalEntryId: entry.id, version: p.version, contentHash: p.content_hash, documentId: p.document_id, gross: totals.gross}});
    return {invoiceId, journalEntryId: entry.id, number: `${series} ${number}`.trim(), ...(newCards.size && {productsLinked: newCards.size}), ...(cogs && {cogs: cogs.total, cogsMissing: cogs.missing, cogsCardPrice: cogs.cardPriced, cogsShort: cogs.short}), ...(stockAdjustments.length && {stockAdjustments})};
  });
}

/**
 * Correct or annul a sales invoice on the invoice itself (called inside the approval transaction). The invoice keeps
 * its id and number and its journal entry keeps its number: lines, VAT rows, totals and entry lines are replaced by
 * the reviewed content, the cost of sales is booked anew for the new lines. Earlier "correction" documents of the
 * invoice (made before corrections were kept on the invoice) are folded into it. What the invoice said before goes
 * to the audit log. Annulment leaves the number in the list, marked, with no amounts and no journal entry.
 */
async function correctInPlace(db, {p, data, annul, lines, totals, vatRows, entryLines, cpId, ctx, company, user, computed, newCards}) {
  const rootId = p.corrects_invoice_id;
  const inv = (await db.query('SELECT * FROM invoices WHERE id=$1 FOR UPDATE', [rootId])).rows[0];
  const d10 = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
  const legacy = (await db.query(`SELECT id, journal_entry_id FROM invoices WHERE related_invoice_id=$1 AND doc_type='correction' ORDER BY id`, [rootId])).rows;
  const groupIds = [rootId, ...legacy.map((r) => r.id)];
  // The invoice as it stood (with its earlier corrections), for the audit log and for an annulled invoice's PDF.
  const cur = legacy.length
    ? (await db.query(`SELECT * FROM invoice_lines WHERE invoice_id=$1 AND description NOT LIKE 'Atšaukiama: %' ORDER BY line_no`, [legacy.at(-1).id])).rows
    : (await db.query('SELECT * FROM invoice_lines WHERE invoice_id=$1 ORDER BY line_no', [rootId])).rows;
  const curVat = (await db.query(`SELECT tax_code, isaf_code, rate, sum(taxable) AS taxable, sum(vat) AS vat FROM invoice_vat_rows WHERE invoice_id = ANY($1::bigint[]) GROUP BY 1,2,3 HAVING sum(taxable) <> 0 OR sum(vat) <> 0`, [groupIds])).rows;
  const curTot = (await db.query('SELECT sum(net_total) AS net, sum(vat_total) AS vat, sum(gross_total) AS gross FROM invoices WHERE id = ANY($1::bigint[])', [groupIds])).rows[0];
  const before = {issueDate: d10(inv.issue_date), dueDate: d10(inv.due_date), counterparty: inv.counterparty_snapshot?.name, net: curTot.net, vat: curTot.vat, gross: curTot.gross,
    lines: cur.map((l) => ({description: l.description, quantity: l.quantity, unit: l.unit, unitPrice: l.unit_price, discount: l.discount, net: l.net, vat: l.vat, gross: l.gross, taxCode: l.tax_code, vatRate: l.vat_rate, accountCode: l.account_code, productId: l.product_id, sku: l.sku, lineType: l.line_type})),
    vatRows: curVat};
  if (!annul && JSON.stringify([before.issueDate, before.dueDate, String(inv.counterparty_id || ''), d10(inv.vat_point_date), inv.payment_reference, inv.order_reference, before.lines.map((l) => [l.description, l.sku || '', String(Number(l.quantity)), l.unit || '', String(Number(l.unitPrice)), String(Number(l.discount || 0)), l.taxCode, l.accountCode, String(l.productId || '')])])
      === JSON.stringify([d10(data.issueDate), d10(data.dueDate), String(cpId || ''), d10(data.vatPointDate), data.paymentReference || '', data.orderReference || '', lines.map((l) => [l.description, l.sku || '', String(Number(l.quantity)), l.unit || '', String(Number(l.unitPrice)), String(Number(l.discount || 0)), l.taxCode, l.accountCode, String(l.productId || '')])])
      && (await db.query(`SELECT coalesce(data->>'notes','') AS n FROM proposals WHERE id=$1`, [inv.proposal_id])).rows[0]?.n === (data.notes || '')) {
    throw new AppError(422, 'no_change', 'Koregavimas nieko nekeičia.');
  }
  const products = [...new Set([...cur.map((l) => l.product_id), ...lines.map((l) => l.productId)].filter(Boolean).map(String))];
  // Old lines whose cost is inside a confirmed monthly cost-of-sales entry (no cost on the line): that cost comes
  // back on this invoice's entry, so the confirmed month stays right when the new lines are costed here.
  const confirmed = async (month) => (await db.query(`SELECT 1 FROM cogs_periods c WHERE c.period=$1 AND (c.journal_entry_id IS NULL OR NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reverses_entry_id=c.journal_entry_id))`, [month])).rowCount > 0;
  const coveredByAccount = new Map();
  if (company.auto_cogs === false && await confirmed(before.issueDate.slice(0, 7))) {
    const ids = [...new Set(cur.filter((l) => l.cogs_amount === null && l.product_id && l.line_type === 'revenue_goods').map((l) => String(l.product_id)))];
    const pos = ids.length ? await stockPositions(db, ids, '9999-12-31', {roles: ctx.roles}) : new Map();
    for (const id of ids) {
      const ps = pos.get(id), rec = ps?.sold.get(String(rootId));
      if (ps && !ps.expensed && rec && rec.v !== 0n) coveredByAccount.set(ps.account, money.add(coveredByAccount.get(ps.account) || '0', fromUnits(rec.v, 2)));
    }
  }
  await allowChange(db);
  // Take the old content out: lines and VAT rows of the invoice and of its earlier correction documents, their entries' lines.
  const entryIds = [inv.journal_entry_id, ...legacy.map((r) => r.journal_entry_id)].filter(Boolean);
  await db.query('UPDATE stock_cost_adjustments SET invoice_id=$1 WHERE invoice_id = ANY($2::bigint[])', [rootId, legacy.map((r) => r.id)]);
  await db.query('DELETE FROM invoice_lines WHERE invoice_id = ANY($1::bigint[])', [groupIds]);
  await db.query('DELETE FROM invoice_vat_rows WHERE invoice_id = ANY($1::bigint[])', [groupIds]);
  await db.query('DELETE FROM journal_lines WHERE entry_id = ANY($1::bigint[])', [entryIds]);
  if (legacy.length) {
    await db.query(`DELETE FROM invoices WHERE id = ANY($1::bigint[])`, [legacy.map((r) => r.id)]);
    await db.query('DELETE FROM journal_entries WHERE id = ANY($1::bigint[])', [legacy.map((r) => r.journal_entry_id).filter(Boolean)]);
  }
  // The cost of the new lines, on stock as it is without this invoice.
  const monthConfirmed = await confirmed(String(annul ? before.issueDate : data.issueDate).slice(0, 7));
  const cogs = !annul && (company.auto_cogs !== false || monthConfirmed) ? await saleCost(db, data, lines, ctx.roles, {root: null}) : null;
  const label = `${inv.series} ${inv.number}`.trim();
  {
    const side = (account, v, debitWhenPositive) => { const pos = money.sign(v) > 0 === debitWhenPositive, amt = money.abs(v); return {account, debit: pos ? amt : '0', credit: pos ? '0' : amt, counterpartyId: null, description: `${label} savikaina`}; };
    const byAccount = new Map(cogs ? cogs.byAccount : []);
    for (const [account, v] of coveredByAccount) byAccount.set(account, money.sub(byAccount.get(account) || '0', v));
    const total = money.sum([...byAccount.values()]);
    if (!money.isZero(total)) entryLines.push(side(ctx.roles.cogs || '6000', total, true));
    for (const [account, v] of byAccount) if (!money.isZero(v)) entryLines.push(side(account, v, false));
  }
  const norm = entryLines.filter((l) => !money.isZero(l.debit || '0') || !money.isZero(l.credit || '0')).map((l) => ({...l, description: l.description || label}));
  let entryId = inv.journal_entry_id;
  const description = annul ? `Anuliuota ${label}: savikainos grąžinimas` : `Pardavimas ${label} – ${data.counterparty.name}`;
  const cpSnapshot = {...data.counterparty, id: String(cpId)};
  const setInvoice = async (extra, values) => db.query(`UPDATE invoices SET issue_date=$2, vat_point_date=$3, due_date=$4, counterparty_id=$5, counterparty_key=$6, counterparty_snapshot=$7, net_total=$8, vat_total=$9, gross_total=$10,
      proposal_id=$11, journal_entry_id=$12, order_reference=$13, payment_reference=$14, edited_at=now(), edited_by=$15, revision=revision+1${extra} WHERE id=$1`,
  [rootId, annul ? inv.issue_date : data.issueDate, annul ? inv.vat_point_date : data.vatPointDate || null, annul ? inv.due_date : data.dueDate || null, annul ? inv.counterparty_id : cpId, annul ? inv.counterparty_key : computed.counterpartyKey,
    annul ? inv.counterparty_snapshot : cpSnapshot, totals.net, totals.vat, totals.gross, p.id, entryId, annul ? inv.order_reference : data.orderReference || '', annul ? inv.payment_reference : data.paymentReference || '', user.id, ...values]);
  if (!norm.length) {
    // No amounts left: the invoice stands in the list with its number, without a journal entry.
    entryId = null;
    await setInvoice(annul ? ', annulled_at=now(), annul_reason=$16, annulled_content=$17' : '', annul ? [String(data.notes || '').replace(/^Anuliuota:\s*/, ''), JSON.stringify(before)] : []);
    if (inv.journal_entry_id) await db.query('DELETE FROM journal_entries WHERE id=$1', [inv.journal_entry_id]);
    // The VAT codes stay as zero rows: i.SAF reports an annulled invoice (type AN) with its codes and no amounts.
  } else {
    const v = validateLines(norm);
    if (!v.ok) throw new AppError(422, 'unbalanced', v.errors.join(' '), {errors: v.errors});
    if (entryId) await db.query('UPDATE journal_entries SET entry_date=$2, description=$3, edited_at=now(), edited_by=$4 WHERE id=$1', [entryId, annul ? before.issueDate : data.issueDate, description, user.id]);
    else entryId = (await db.query(`INSERT INTO journal_entries(entry_date, description, source_type, source_id, idempotency_key, created_by) VALUES ($1,$2,'invoice',$3,$4,$5) RETURNING id`, [annul ? before.issueDate : data.issueDate, description, String(rootId), `proposal:${p.id}`, user.id])).rows[0].id;
    for (const l of norm) await db.query('INSERT INTO journal_lines(entry_id, account_code, debit, credit, counterparty_id, description) VALUES ($1,$2,$3,$4,$5,$6)', [entryId, String(l.account), money.norm(l.debit || '0'), money.norm(l.credit || '0'), l.counterpartyId || null, l.description || '']);
    await setInvoice(annul ? ', annulled_at=now(), annul_reason=$16, annulled_content=$17' : '', annul ? [String(data.notes || '').replace(/^Anuliuota:\s*/, ''), JSON.stringify(before)] : []);
    let n = 0;
    for (const l of lines) {
      n++;
      await db.query(`INSERT INTO invoice_lines(invoice_id, line_no, description, sku, product_id, quantity, unit, unit_price, discount, net, tax_code, vat_rate, vat, gross, account_code, line_type, vat_treatment, rule_id, cogs_amount)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
      [rootId, n, l.description, l.sku || '', l.productId || null, l.quantity, l.unit || '', l.unitPrice, money.norm(l.discount || '0'), l.net, l.taxCode, l.rate ?? '0', l.vat, l.gross, l.accountCode, l.lineType, l.vatTreatment, null, cogs?.byLine.get(l) ?? null]);
    }
    for (const v2 of vatRows) await db.query(`INSERT INTO invoice_vat_rows(invoice_id, tax_code, isaf_code, rate, taxable, vat, deductible_vat) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [rootId, v2.taxCode, v2.isafCode || '', v2.rate, v2.taxable, v2.vat, v2.deductible]);
  }
  // An annulled invoice keeps its VAT codes as zero rows: i.SAF reports it (type AN) with its codes and no amounts.
  if (annul) for (const v of curVat) await db.query(`INSERT INTO invoice_vat_rows(invoice_id, tax_code, isaf_code, rate, taxable, vat, deductible_vat) VALUES ($1,$2,$3,$4,0,0,0)`, [rootId, v.tax_code, v.isaf_code || '', v.rate]);
  const stockAdjustments = company.auto_cogs !== false && products.length ? await reconcileStock(db, products, {date: d10(data.issueDate) < before.issueDate ? d10(data.issueDate) : before.issueDate, roles: ctx.roles, userId: user.id, invoiceId: rootId, label: `${label} (pataisyta)`, key: `p${p.id}`}) : [];
  const revision = (await db.query('SELECT revision FROM invoices WHERE id=$1', [rootId])).rows[0].revision;
  await db.query(`UPDATE proposals SET status='approved', decided_by=$2, decided_at=now() WHERE id=$1`, [p.id, user.id]);
  if (p.document_id) {
    await db.query(`UPDATE documents SET processing_status='posted', counterparty_id=$2, issue_date=$3, updated_at=now() WHERE id=$1`, [p.document_id, annul ? inv.counterparty_id : cpId, annul ? inv.issue_date : data.issueDate]);
    await refreshSearch(db, p.document_id);
  }
  // The PDF is issued again with the same number, marked as corrected or annulled.
  await enqueue(db, 'render_invoice_pdf', {invoiceId: String(rootId), revision}, {idempotencyKey: `pdf:${rootId}:r${revision}`});
  await audit(db, {userId: user.id, action: annul ? 'invoice.annul' : 'invoice.edit', entityType: 'invoice', entityId: rootId, details: {proposalId: p.id, revision, before, after: annul ? null : {net: totals.net, vat: totals.vat, gross: totals.gross, issueDate: data.issueDate}, mergedCorrections: legacy.map((r) => r.id)}});
  await audit(db, {userId: user.id, action: 'proposal.approve', entityType: 'proposal', entityId: p.id, details: {invoiceId: rootId, journalEntryId: entryId, version: p.version, contentHash: p.content_hash, documentId: p.document_id, gross: totals.gross, inPlace: true}});
  return {invoiceId: rootId, journalEntryId: entryId, number: label, edited: true, ...(annul && {annulled: true}), ...(newCards?.size && {productsLinked: newCards.size}), ...(cogs && {cogs: cogs.total, cogsMissing: cogs.missing, cogsCardPrice: cogs.cardPriced, cogsShort: cogs.short}), ...(stockAdjustments.length && {stockAdjustments})};
}

/**
 * Cost of the goods on a sales invoice on the moving average (stockPositions): a sale takes its share of the stock
 * value on the invoice date (the card's purchase price when nothing was bought); a returned or reversed line comes
 * back at what the sale of that invoice group cost (`root`: the original invoice of a credit note or correction). A
 * correction first takes back what its invoice group issued (`addBack`). Lines whose cost is unknown are listed in
 * `missing` and stay for the monthly cost-of-sales check; `short` lists goods sold beyond what was in stock.
 */
async function saleCost(db, data, lines, roles, {root = null, addBack = false} = {}) {
  if (!roles.cogs || !roles.inventory) return null;
  const goods = lines.filter((l) => l.productId && l.lineType === 'revenue_goods' && l.quantity && !money.isZero(l.quantity));
  if (!goods.length) return null;
  const ids = [...new Set(goods.map((l) => String(l.productId)))];
  const products = new Map((await db.query(`SELECT id, sku, name, kind, purchase_price, track_stock FROM products WHERE id = ANY($1::bigint[])`, [ids])).rows.map((r) => [String(r.id), r]));
  const pos = await stockPositions(db, ids, data.issueDate, {roles});
  const byLine = new Map(), byAccount = new Map(), missing = [], cardPriced = [], short = [];
  // Each product once, by its net quantity on this document (as stockPositions replays it), then shared over its lines.
  for (const id of ids) {
    const prod = products.get(id), p = pos.get(id), mine = goods.filter((l) => String(l.productId) === id);
    if (!prod || prod.kind !== 'goods' || prod.track_stock === false) continue;
    if (p.expensed) { for (const l of mine) byLine.set(l, '0.00'); continue; } // bought straight into expenses: the cost is already there
    const st = {q: p.state.q, v: p.state.v}, rec = (root && p.sold.get(String(root))) || {q: 0n, v: 0n};
    const lineQ = mine.reduce((a, l) => a + toUnits(String(l.quantity), 4), 0n);
    // A correction replaces what its invoice group issued: only the difference moves stock.
    const net = lineQ - (addBack ? rec.q : 0n);
    let c = 0n;
    if (net > 0n) {
      let unit = p.state.avg;
      if (unit === null && st.q <= 0n && prod.purchase_price !== null && prod.purchase_price !== undefined) { unit = toUnits(money.norm(prod.purchase_price), 4); cardPriced.push(prod.sku || prod.name); }
      if (net > st.q) short.push(prod.sku || prod.name);
      // Nothing bought yet and no price on the card: cost 0 for now – the purchase, when entered, re-prices the sale.
      if (st.q <= 0n && unit === null) missing.push(prod.sku || prod.name);
      c = issueCost(st, net, unit);
    } else if (net < 0n) {
      const back = -net;
      if (rec.q > 0n) c = -(back >= rec.q ? rec.v : divRound(rec.v * back, rec.q));
      else if (p.state.avg !== null) c = -divRound(back * p.state.avg, 10n ** 6n);
      else missing.push(prod.sku || prod.name);
    }
    const total = (addBack ? rec.v : 0n) + c;
    // Shared over the product's lines by quantity; the last line takes the rounding.
    let left = total;
    mine.forEach((l, i) => {
      const part = i === mine.length - 1 ? left : lineQ === 0n ? (i === 0 ? total : 0n) : divRound(total * toUnits(String(l.quantity), 4), lineQ);
      left -= part;
      byLine.set(l, fromUnits(part, 2));
    });
    byAccount.set(p.account, money.add(byAccount.get(p.account) || '0', fromUnits(total, 2)));
  }
  return {byLine, byAccount, total: money.sum([...byLine.values()]), missing, cardPriced, short};
}

/** Delta between the corrected data and what is currently posted for the invoice group. */
async function correctionDelta(db, invoiceId, next) {
  const group = (await db.query(`SELECT id FROM invoices WHERE id=$1 OR (related_invoice_id=$1 AND doc_type='correction')`, [invoiceId])).rows.map((r) => r.id);
  const oldLines = (await db.query(`SELECT * FROM invoice_lines WHERE invoice_id = ANY($1) ORDER BY invoice_id, line_no`, [group])).rows;
  const oldVat = (await db.query(`SELECT tax_code, isaf_code, rate, sum(taxable) AS taxable, sum(vat) AS vat, sum(deductible_vat) AS deductible FROM invoice_vat_rows WHERE invoice_id = ANY($1) GROUP BY 1,2,3`, [group])).rows;
  const oldTotals = (await db.query(`SELECT sum(net_total) AS net, sum(vat_total) AS vat, sum(gross_total) AS gross, sum(deductible_vat) AS ded FROM invoices WHERE id = ANY($1)`, [group])).rows[0];
  const oldEntries = (await db.query(`SELECT l.account_code, l.counterparty_id, sum(l.debit - l.credit) AS amt FROM journal_lines l JOIN invoices i ON i.journal_entry_id = l.entry_id WHERE i.id = ANY($1) GROUP BY 1,2`, [group])).rows;
  const negQty = (q) => (String(q).startsWith('-') ? String(q).slice(1) : `-${q}`);
  const lines = [
    ...oldLines.map((l) => ({description: `Atšaukiama: ${l.description}`, sku: l.sku, productId: l.product_id, quantity: negQty(l.quantity), unit: l.unit, unitPrice: l.unit_price,
      discount: money.neg(l.discount), net: money.neg(l.net), taxCode: l.tax_code, rate: l.vat_rate, vat: money.neg(l.vat), gross: money.neg(l.gross), accountCode: l.account_code, lineType: l.line_type, vatTreatment: l.vat_treatment, cogsAmount: l.cogs_amount === null ? null : money.neg(l.cogs_amount)})),
    ...next.lines,
  ];
  const vatMap = new Map();
  for (const v of oldVat) vatMap.set(v.tax_code, {taxCode: v.tax_code, isafCode: v.isaf_code, rate: v.rate, taxable: money.neg(v.taxable), vat: money.neg(v.vat), deductible: money.neg(v.deductible)});
  for (const v of next.vatRows) {
    const cur = vatMap.get(v.taxCode) || {taxCode: v.taxCode, isafCode: v.isafCode, rate: v.rate, taxable: '0.00', vat: '0.00', deductible: '0.00'};
    vatMap.set(v.taxCode, {...cur, taxable: money.add(cur.taxable, v.taxable), vat: money.add(cur.vat, v.vat), deductible: money.add(cur.deductible, v.deductible)});
  }
  const signed = new Map();
  for (const e of oldEntries) signed.set(`${e.account_code}|${e.counterparty_id || ''}`, money.neg(e.amt));
  for (const e of next.entryLines) { const k = `${e.account}|${e.counterpartyId || ''}`; signed.set(k, money.add(signed.get(k) || '0', money.sub(e.debit, e.credit))); }
  const entryLines = [...signed].filter(([, a]) => !money.isZero(a)).map(([k, a]) => { const [account, cp] = k.split('|'); const pos = money.sign(a) > 0; return {account, debit: pos ? money.norm(a) : '0', credit: pos ? '0' : money.abs(a), counterpartyId: cp || null, description: 'Koregavimas'}; });
  return {lines, vatRows: [...vatMap.values()].filter((v) => !money.isZero(v.taxable) || !money.isZero(v.vat) || !money.isZero(v.deductible)),
    totals: {net: money.sub(next.totals.net, oldTotals.net), vat: money.sub(next.totals.vat, oldTotals.vat), gross: money.sub(next.totals.gross, oldTotals.gross), deductible: money.sub(next.totals.deductible, oldTotals.ded)}, entryLines};
}

/** Bulk approval: only explicitly selected, fully validated proposals; each in its own transaction. */
export async function bulkApprove(pool, user, items) {
  requireCap(user, 'approve');
  if (!Array.isArray(items) || !items.length || items.length > 100) throw new AppError(400, 'bad_request', 'Pasirinkite nuo 1 iki 100 dokumentų.');
  const results = [];
  for (const it of items) {
    try {
      const r = await approveProposal(pool, user, String(it.proposalId), {contentHash: String(it.contentHash || '')});
      results.push({proposalId: it.proposalId, ok: true, ...r});
    } catch (e) {
      results.push({proposalId: it.proposalId, ok: false, error: e.message, code: e.code, issues: e.details?.issues});
    }
  }
  return results;
}

// ------------------------------------------------------------------ split / re-extract
export async function splitDocument(pool, storage, user, documentId, ranges) {
  requireCap(user, 'write');
  const doc = await loadDocumentForUser(pool, user, documentId);
  if (doc.processing_status === 'posted') throw new AppError(409, 'posted', 'Užregistruoto dokumento skaidyti negalima.');
  const file = await currentOriginal(pool, documentId);
  if (file.mime !== 'application/pdf') throw new AppError(400, 'not_pdf', 'Skaidyti galima tik PDF failus.');
  if (!Array.isArray(ranges) || ranges.length < 2 || ranges.length > 20) throw new AppError(400, 'bad_ranges', 'Nurodykite bent dvi puslapių grupes.');
  const dir = await storage.tempDir('split');
  try {
    const src = path.join(dir, 'in.pdf');
    await fs.writeFile(src, await storage.read(file.storage_key));
    const {stdout} = await run('pdfinfo', [src]);
    const pages = Number(/Pages:\s+(\d+)/.exec(stdout)?.[1] || 0);
    const parts = [];
    for (const [i, r] of ranges.entries()) {
      const from = Number(r.from), to = Number(r.to);
      if (!(from >= 1 && to >= from && to <= pages)) throw new AppError(400, 'bad_ranges', `Netinkamas puslapių intervalas ${r.from}–${r.to}.`);
      const outs = [];
      for (let pg = from; pg <= to; pg++) { const o = path.join(dir, `p${i}-${pg}.pdf`); await run('pdfseparate', ['-f', String(pg), '-l', String(pg), src, o]); outs.push(o); }
      const merged = path.join(dir, `part${i}.pdf`);
      if (outs.length === 1) await fs.copyFile(outs[0], merged); else await run('pdfunite', [...outs, merged]);
      parts.push({from, to, buffer: await fs.readFile(merged)});
    }
    return await tx(pool, async (db) => {
      const created = [];
      for (const part of parts) {
        const child = await createDocument(db, {kind: 'unknown', title: `${doc.title || 'Dokumentas'} (psl. ${part.from}–${part.to})`, confidentiality: doc.confidentiality, workflow: 'invoice', parent_document_id: documentId}, user.id);
        await addFile(db, storage, {documentId: child.id, buffer: part.buffer, mime: 'application/pdf', originalName: `${file.original_name.replace(/\.pdf$/i, '')}-p${part.from}-${part.to}.pdf`, role: 'original', derivedFrom: file.id, userId: user.id, note: `Padalinta iš dokumento #${documentId}, psl. ${part.from}–${part.to}`});
        await db.query(`INSERT INTO document_links(from_document_id, to_document_id, relation, created_by) VALUES ($1,$2,'split_part',$3)`, [documentId, child.id, user.id]);
        await enqueue(db, 'extract_invoice', {documentId: child.id}, {idempotencyKey: `extract:${child.id}:1`});
        created.push(child.id);
      }
      await db.query(`UPDATE proposals SET status='superseded' WHERE document_id=$1 AND status='open'`, [documentId]);
      await db.query(`UPDATE documents SET processing_status='stored', workflow='vault', notes = trim(notes || ' Padalinta į dokumentus: ' || $2), updated_at=now() WHERE id=$1`, [documentId, created.map((c) => `#${c}`).join(', ')]);
      await audit(db, {userId: user.id, action: 'document.split', entityType: 'document', entityId: documentId, details: {parts: created, ranges}});
      return {documents: created};
    });
  } finally {
    await fs.rm(dir, {recursive: true, force: true});
  }
}

export async function requestReextract(pool, user, documentId) {
  requireCap(user, 'write');
  return tx(pool, async (db) => {
    const doc = await loadDocumentForUser(db, user, documentId, {forUpdate: true});
    if (doc.workflow !== 'invoice') throw new AppError(400, 'not_invoice', 'Dokumentas nėra sąskaitų dėžutėje.');
    if (doc.processing_status !== 'posted') await db.query(`UPDATE documents SET processing_status='processing' WHERE id=$1`, [documentId]);
    const n = (await db.query('SELECT count(*) AS n FROM extractions WHERE document_id=$1', [documentId])).rows[0].n;
    await enqueue(db, 'extract_invoice', {documentId: String(documentId), force: true}, {idempotencyKey: `extract:${documentId}:${Number(n) + 1}:${Date.now()}`});
    await audit(db, {userId: user.id, action: 'document.reextract_requested', entityType: 'document', entityId: documentId});
    return {queued: true};
  });
}

/** Re-run validation against the current database state (duplicates, locks) without a new version. */
export async function liveValidation(db, p) {
  if (p.status !== 'open') return p.validation;
  const ctx = await loadContext(db);
  const first = computeProposal(p.data, {...ctx, duplicates: {}});
  const fileSha = p.document_id ? (await currentOriginal(db, p.document_id))?.sha256 : null;
  const duplicates = p.kind === 'correction' ? {} : await findDuplicates(db, {data: p.data, computed: first.computed, documentId: p.document_id, fileSha});
  const {computed, issues, blocking} = computeProposal(p.data, {...ctx, duplicates});
  if (p.kind === 'correction') issues.push(...(p.validation.issues || []).filter((i) => i.code === 'correction'));
  return {issues, computed, blocking, live: true};
}
