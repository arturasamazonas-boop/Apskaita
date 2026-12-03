// Purchase invoices printed to PDF as pictures (no text layer) with a fully ruled line table and a totals box:
// the layout of "PVM SĄSKAITA - FAKTŪRA / Serija … Nr. …" produced by a common Lithuanian accounting program.
// Companies and numbers are fictional.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {extractPdf, eraseRulesInGray} from '../src/extraction/text.mjs';
import {parseInvoice} from '../src/extraction/invoice-parser.mjs';
import {proposalFromExtraction} from '../src/invoices/engine.mjs';

const FONT = new URL('../assets/fonts/DejaVuSans.ttf', import.meta.url).pathname;
const FONT_B = new URL('../assets/fonts/DejaVuSans-Bold.ttf', import.meta.url).pathname;
const v = (f) => (f && f.value !== undefined && f.value !== null ? f.value : '');

const COLS = [{x: 26, w: 24}, {x: 50, w: 190}, {x: 240, w: 82}, {x: 322, w: 48}, {x: 370, w: 52}, {x: 422, w: 68}, {x: 490, w: 76}];
const RIGHT = 566;

/** One page of the invoice; returns the y under the last drawn row. */
function drawPage(d, {first, pageNo, pages, rows, totals}) {
  const T = (s, x, y, o = {}) => d.font(o.bold ? 'b' : 'r').fontSize(o.size || 9).text(s, x, y, {lineBreak: false, ...(o.w ? {width: o.w, align: o.align || 'left'} : {})});
  let y;
  if (first) {
    T('PVM SĄSKAITA - FAKTŪRA', 100, 44, {size: 14});
    T('Serija  TVR  Nr.  0213', 124, 64, {bold: true, size: 11});
    T(`Lapas ${pageNo}${pages > 1 ? ` iš ${pages}` : ''}`, 470, 44, {w: 96, align: 'right'});
    T('2026 m. rugpjūčio 31 d.', 420, 66, {w: 146, align: 'right'});
    T('Pardavėjas', 22, 88, {size: 8}); T('Tvoros ir tinklai, UAB', 82, 87, {bold: true});
    T('Kodas  304455667', 420, 90, {w: 146, align: 'right'});
    T('Pramonės g. 15, LT-60116 Raseiniai, Lietuvos Respublika', 82, 100);
    T('PVM mokėtojo kodas  LT100004455612', 360, 101, {w: 206, align: 'right'});
    T('Tel. +370 600 00000', 82, 112);
    T('a.s LT121000011101001000, AB bankas "Swedbank", kodas 73000', 82, 124);
    T('Pirkėjas', 22, 142, {size: 8}); T('UAB „Pavyzdinė prekyba“', 82, 141, {bold: true});
    T('Kodas  305555555', 420, 143, {w: 146, align: 'right'});
    T('Gedimino pr. 1, LT-01103 Vilnius', 82, 154);
    T('Tel. +370 600 11111', 82, 166);
    y = 184;
  } else {
    T('Tęsinys  Serija  TVR  Nr.  0213', 22, 14, {bold: true, size: 11});
    T(`Lapas ${pageNo} iš ${pages}`, 470, 16, {w: 96, align: 'right'});
    y = 30;
  }
  // Header: two text lines, every word centred in its cell.
  const head = [['Eil.', 'Nr.'], ['Prekės (paslaugos) pavadinimas', ''], ['Artikulas', ''], ['Mato', 'vien.'], ['Kiekis', ''], ['Kaina', 'EUR'], ['Suma', 'EUR']];
  const hh = 30;
  d.lineWidth(1).rect(COLS[0].x, y, RIGHT - COLS[0].x, hh).stroke();
  COLS.forEach((c, i) => {
    if (i) d.moveTo(c.x, y).lineTo(c.x, y + hh).stroke();
    T(head[i][0], c.x, y + 4, {size: 8, w: c.w, align: 'center'});
    if (head[i][1]) T(head[i][1], c.x, y + 15, {size: 8, w: c.w, align: 'center'});
  });
  y += hh;
  for (const r of rows) {
    const h = 6 + r.desc.length * 11;
    d.lineWidth(0.6).rect(COLS[0].x, y, RIGHT - COLS[0].x, h).stroke();
    COLS.forEach((c, i) => { if (i) d.moveTo(c.x, y).lineTo(c.x, y + h).stroke(); });
    T(String(r.no), COLS[0].x, y + 3, {w: COLS[0].w, align: 'center'});
    r.desc.forEach((line, k) => T(line, COLS[1].x + 3, y + 3 + k * 11));
    T(r.unit, COLS[3].x, y + 3, {w: COLS[3].w, align: 'center'});
    T(r.qty, COLS[4].x, y + 3, {w: COLS[4].w - 6, align: 'right'});
    T(r.price, COLS[5].x, y + 3, {w: COLS[5].w - 6, align: 'right'});
    T(r.sum, COLS[6].x, y + 3, {w: COLS[6].w - 6, align: 'right'});
    y += h;
  }
  if (totals) {
    y += 4;
    d.lineWidth(1.2).rect(258, y, RIGHT - 258, totals.length * 15 + 4).stroke();
    totals.forEach(([label, amount, bold], k) => {
      T(label, 262, y + 4 + k * 15, {size: 8, w: 190, align: 'right', bold});
      T(amount, COLS[6].x, y + 3 + k * 15, {w: COLS[6].w - 6, align: 'right', bold});
    });
    y += totals.length * 15 + 16;
    T('Suma žodžiais', 32, y, {size: 8}); T('Du tūkstančiai septyni šimtai dešimt Eurų 40 ct.', 120, y);
    d.lineWidth(0.5).moveTo(120, y + 11).lineTo(330, y + 11).stroke();
    T('Išdavė', 32, y + 16, {size: 8}); d.moveTo(86, y + 26).lineTo(286, y + 26).stroke();
    T('pareigos, pavardė, parašas', 130, y + 28, {size: 6});
  } else {
    T('Tęsinys sekančiam lape', 400, y + 6, {bold: true, size: 10, w: 166, align: 'right'});
  }
  T('sask 260908', 22, 800, {size: 7});
}

const ROWS_P1 = [
  {no: 1, desc: ['Tinklas miško tvoros, 1500 mm.,', '[150/21/15], d-1.5/1.9 mm., 50 m., ZN,', 'MTTZN'], unit: 'rul', qty: '15', price: '44.0001', sum: '660.00'},
  {no: 2, desc: ['Stulpas tvorai, apvalus, D38 mm, H2.5 m,', '(st. 1.2), ZN (cinkas), STZN382512'], unit: 'vnt', qty: '270', price: '4.0000', sum: '1080.00'},
  {no: 3, desc: ['Transporto paslaugos'], unit: 'vnt', qty: '1', price: '90.0000', sum: '90.00'},
  {no: 4, desc: ['Geotekstilė neaustinė 4.5x100m 200g/m2', 'juoda sp.'], unit: 'm2', qty: '900', price: '0.8500', sum: '765.00'},
  {no: 5, desc: ['Laistymo prekės'], unit: 'vnt', qty: '1', price: '130.5440', sum: '130.54'},
];
const ROWS_P2 = [
  {no: 6, desc: ['Laistymo valdiklis X2 14 zonų', 'suderinamas su WiFi'], unit: 'vnt', qty: '1', price: '305.7850', sum: '305.79'},
  {no: 7, desc: ['Jungtis su žele'], unit: 'vnt', qty: '18', price: '1.2810', sum: '23.06'},
];
// 660 + 1080 + 90 + 765 + 130.54 + 305.79 + 23.06 = 3054.39; discount 51.48 → 3002.91; VAT 21 % 630.61; total 3633.52
const TOTALS = [['Nuolaida', '51.48'], ['Apmokestinama suma 21 % PVM', '3002.91'], ['PVM 21 %', '630.61'], ['Bendra suma', '3633.52', true]];

/** Draw with pdfkit, then turn every page into a picture: a PDF without a text layer, as "Print to PDF" over a remote desktop makes. */
async function pictureOnlyPdf(dir, pages) {
  const {default: PDFDocument} = await import('pdfkit');
  const src = path.join(dir, 'src.pdf');
  await new Promise((res) => {
    const d = new PDFDocument({size: 'A4', margin: 20, autoFirstPage: false}); const ws = fs.createWriteStream(src); d.pipe(ws);
    d.registerFont('r', FONT); d.registerFont('b', FONT_B);
    pages.forEach((p) => { d.addPage(); drawPage(d, p); });
    d.end(); ws.on('finish', res);
  });
  execFileSync('pdftoppm', ['-r', '200', '-gray', '-png', src, path.join(dir, 'pg')]);
  const pngs = fs.readdirSync(dir).filter((f) => /^pg-\d+\.png$/.test(f)).sort().map((f) => path.join(dir, f));
  const out = path.join(dir, 'pictures.pdf');
  execFileSync('convert', [...pngs, '-density', '200', '-units', 'PixelsPerInch', out]);
  return out;
}

test('ruled tables: rules are erased from the picture, text and thick filled areas stay', () => {
  const W = 400, H = 200, px = Buffer.alloc(W * H, 255);
  const rect = (x0, y0, x1, y1) => { for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) px[y * W + x] = 0; };
  rect(20, 50, 380, 52);      // a horizontal rule, 2 px
  rect(100, 20, 102, 180);    // a vertical rule
  rect(40, 100, 48, 112);     // a letter-sized blob
  rect(150, 120, 350, 160);   // a filled band (a dark table header)
  const {px: out, erased} = eraseRulesInGray(px, W, H, {minLen: 60, maxThick: 6});
  assert.ok(erased >= 2);
  assert.equal(out[51 * W + 200], 255, 'horizontal rule gone');
  assert.equal(out[150 * W + 101], 255, 'vertical rule gone');
  assert.equal(out[105 * W + 44], 0, 'the letter stays');
  assert.equal(out[140 * W + 250], 0, 'the filled band stays');
});

test('a picture-only PDF with a ruled table, a totals box and a document discount, on two pages, is read in full', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxed-'));
  try {
    const file = await pictureOnlyPdf(dir, [
      {first: true, pageNo: 1, pages: 2, rows: ROWS_P1},
      {first: false, pageNo: 2, pages: 2, rows: ROWS_P2, totals: TOTALS},
    ]);
    const doc = await extractPdf(file, dir);
    assert.deepEqual(doc.pages.map((p) => p.method), ['ocr', 'ocr']);
    const ex = parseInvoice(doc);
    assert.equal(v(ex.docType), 'vat_invoice');
    assert.equal(v(ex.series), 'TVR'); assert.equal(v(ex.number), '0213');
    assert.equal(v(ex.issueDate), '2026-08-31');
    // Supplier: name beside the label, codes at the right edge of the same rows.
    assert.equal(v(ex.seller.name), 'Tvoros ir tinklai, UAB');
    assert.equal(v(ex.seller.companyCode), '304455667');
    assert.equal(v(ex.seller.vatCode), 'LT100004455612');
    assert.equal(v(ex.seller.iban), 'LT121000011101001000');
    assert.match(v(ex.seller.address), /Pramonės g\. 15/);
    assert.equal(v(ex.buyer.companyCode), '305555555');
    assert.match(v(ex.buyer.name), /Pavyzdinė prekyba/);
    // Lines: all seven, from both pages; the totals box and the page footer are not lines.
    assert.equal(ex.lines.length, 7, JSON.stringify(ex.lines.map((l) => v(l.description))));
    assert.deepEqual(ex.lines.map((l) => [v(l.quantity), v(l.unitPrice), v(l.net)]), [...ROWS_P1, ...ROWS_P2].map((r) => [r.qty, r.price, r.sum]));
    assert.deepEqual(ex.lines.map((l) => v(l.unit)), ['rul', 'vnt', 'vnt', 'm2', 'vnt', 'vnt', 'vnt']);
    // Descriptions keep their first word (left-aligned under a centred header) and their wrapped lines.
    assert.match(v(ex.lines[0].description), /^Tinklas miško tvoros, 1500 mm\.,.*150\/21\/15.*MTTZN$/);
    assert.match(v(ex.lines[1].description), /^Stulpas tvorai.*\(st\. 1\.2\).*STZN382512$/);
    assert.match(v(ex.lines[3].description), /^Geotekstilė .* juoda sp\.$/);
    assert.equal(v(ex.lines[4].description), 'Laistymo prekės');
    assert.ok(!ex.lines.some((l) => /sask|260908|Nuolaida|Apmokestinama/i.test(v(l.description))));
    // No number is left for the reviewer to confirm: each row's quantity × price agrees with its amount.
    for (const l of ex.lines) for (const k of ['quantity', 'unitPrice', 'net']) assert.equal(l[k].status, 'ok', `${k}: ${JSON.stringify(l[k])}`);
    // Totals from the box.
    assert.equal(v(ex.totals.net), '3002.91'); assert.equal(v(ex.totals.vat), '630.61'); assert.equal(v(ex.totals.gross), '3633.52');
    assert.equal(v(ex.totals.discount), '51.48');
    assert.deepEqual(ex.totals.vatByRate.map((r) => [r.rate, r.value]), [['21', '630.61']]);
    assert.equal(ex.splitHint, null, 'a continuation page is not a second document');

    // The proposal: purchase register, VAT rate from the totals row, the document discount spread over the lines.
    const company = {name: 'UAB Pavyzdinė prekyba', company_code: '305555555', vat_code: 'LT100015555519', currency: 'EUR'};
    const p = proposalFromExtraction(ex, {company, taxCodes: [], rules: [], products: [], today: '2026-12-01'});
    assert.equal(p.register, 'purchase');
    assert.equal(p.counterparty.name, 'Tvoros ir tinklai, UAB');
    assert.ok(p.lines.every((l) => l.vatRate === '21'));
    const nets = p.lines.map((l) => Number(l.sourceNet));
    assert.equal(Math.round(nets.reduce((s, x) => s + x, 0) * 100), 300291, 'lines add up to the net total after the discount');
    assert.equal(Math.round(p.lines.reduce((s, l) => s + Number(l.discount), 0) * 100), 5148);
    assert.ok(p.extractionNotes.some((n) => /bendra nuolaida 51\.48/.test(n)));
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});
