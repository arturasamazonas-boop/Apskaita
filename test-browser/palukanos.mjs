// Browser test of the public interest calculator (/palukanos): it works without a server behind it – reading an
// agreement (DOCX and PDF), the calculation and the Excel file all happen in the page – and the page cannot send
// anything: every attempt is refused by the browser, and no request is made after the page has loaded.
// Usage: node test-browser/palukanos.mjs [screenshot dir]
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import PDFDocument from 'pdfkit';
import JSZip from 'jszip';
import ExcelJS from 'exceljs';
import {handlePalukanos} from '../src/tools/palukanos.mjs';
import {calcInterest} from '../src/loans/interest.mjs';

const shots = process.argv[2] || path.join(os.tmpdir(), 'palukanos-shots');
await fs.mkdir(shots, {recursive: true});
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'palukanos-'));

const LINES = ['PASKOLOS SUTARTIS Nr. PS-2026/07', '2026 m. kovo 2 d., Vilnius',
  'UAB „Skolintojas“, juridinio asmens kodas 301111111, toliau – Paskolos davėjas, ir UAB „Gavėjas“, juridinio asmens kodas 302222222, toliau – Paskolos gavėjas, sudarė šią sutartį.',
  '1. Paskolos davėjas suteikia Paskolos gavėjui 50 000,00 EUR paskolą.',
  '2. Už naudojimąsi paskola mokamos 6,5 % metinės palūkanos. Palūkanos skaičiuojamos laikant, kad metai turi 365 dienas.',
  '3. Paskolos gavėjas įsipareigoja paskolą grąžinti iki 2027-03-01.',
  '4. Pavėluotai sumokėjus, mokami 0,05 % delspinigiai už kiekvieną pradelstą dieną.'];
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
async function docx(lines) {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file('_rels/.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  // Runs split in the middle of a sentence, as Word writes them.
  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${lines.map((l) => { const k = Math.floor(l.length / 2); return `<w:p><w:r><w:t xml:space="preserve">${esc(l.slice(0, k))}</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">${esc(l.slice(k))}</w:t></w:r></w:p>`; }).join('')}</w:body></w:document>`);
  return zip.generateAsync({type: 'nodebuffer'});
}
const pdf = (lines) => new Promise((resolve) => {
  const d = new PDFDocument({size: 'A4', margin: 56}); const parts = [];
  d.on('data', (c) => parts.push(c)); d.on('end', () => resolve(Buffer.concat(parts)));
  d.font(new URL('../assets/fonts/DejaVuSans.ttf', import.meta.url).pathname).fontSize(11);
  for (const l of lines) { d.text(l, {align: 'justify'}); d.moveDown(0.6); }
  if (!lines.length) d.rect(60, 60, 300, 200).fill('#888');   // a "scan": a picture, no text
  d.end();
});
await fs.writeFile(path.join(tmp, 'sutartis.docx'), await docx(LINES));
await fs.writeFile(path.join(tmp, 'sutartis.pdf'), await pdf(LINES));
await fs.writeFile(path.join(tmp, 'skenuota.pdf'), await pdf([]));
await fs.writeFile(path.join(tmp, 'nuotrauka.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70]));

const hits = [];   // every request the server receives
const server = http.createServer((req, res) => { hits.push(`${req.method} ${req.url}`); handlePalukanos(req, res).then((done) => { if (!done) { res.writeHead(404); res.end(); } }); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch(process.env.PW_CHROMIUM ? {executablePath: process.env.PW_CHROMIUM} : {});
const results = [];
const step = async (name, fn) => { try { await fn(); results.push(`  ✓ ${name}`); } catch (e) { results.push(`  ✗ ${name}\n    ${String(e.message).split('\n').slice(0, 6).join('\n    ')}`); throw e; } };
const tileOf = (page, label) => page.locator('.tile', {hasText: label}).locator('.tile-value').textContent();
const norm = (s) => s.replace(/\s/g, ' ');

try {
  const context = await browser.newContext({locale: 'lt-LT', viewport: {width: 1100, height: 900}, acceptDownloads: true});
  const page = await context.newPage();
  const errors = [], requests = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('request', (r) => { if (!r.url().startsWith('blob:') && !r.url().startsWith('data:')) requests.push(r.url()); });

  await step('the page loads only its own files and proves that the browser blocks sending', async () => {
    const res = await page.goto(`${base}/palukanos`);
    const csp = res.headers()['content-security-policy'];
    assert.match(csp, /connect-src 'none'/); assert.match(csp, /form-action 'none'/); assert.match(csp, /default-src 'none'/);
    await page.locator('.proof.ok').waitFor();
    await page.waitForFunction(() => typeof globalThis.ExcelJS === 'object' && typeof globalThis.JSZip === 'function');
    await page.waitForTimeout(1500);   // the PDF reader is loaded ahead of time
    for (const u of requests) assert.ok(u.startsWith(`${base}/palukanos`), `a request elsewhere: ${u}`);
    assert.ok(hits.some((h) => h.includes('pdf.worker.min.mjs')), 'the PDF reader is loaded with the page');
    assert.ok(!hits.some((h) => h.includes('patikra=')), 'the page\'s own attempt to reach the server never arrived');
    // Every way out is refused by the browser.
    const out = await page.evaluate(async () => {
      const r = {};
      r.fetch = await fetch('https://example.com/', {method: 'POST', body: 'x', mode: 'no-cors'}).then(() => 'sent', () => 'blocked');
      r.own = await fetch('/palukanos', {method: 'POST', body: 'x'}).then(() => 'sent', () => 'blocked');
      r.xhr = await new Promise((done) => { const x = new XMLHttpRequest(); x.onload = () => done('sent'); x.onerror = () => done('blocked'); try { x.open('POST', '/palukanos'); x.send('x'); } catch { done('blocked'); } });
      try { navigator.sendBeacon('/palukanos?beacon', 'x'); } catch { /* refused at once */ }   // queued or not, it must never arrive (checked on the server below)
      r.socket = await new Promise((done) => { try { const w = new WebSocket(`ws://${location.host}/palukanos`); w.onopen = () => done('sent'); w.onerror = () => done('blocked'); } catch { done('blocked'); } });
      r.image = await new Promise((done) => { const i = new Image(); i.onload = () => done('sent'); i.onerror = () => done('blocked'); i.src = 'https://example.com/p.png?d=secret'; });
      return r;
    });
    assert.deepEqual(out, {fetch: 'blocked', own: 'blocked', xhr: 'blocked', socket: 'blocked', image: 'blocked'});
    // A form submitted to the server (in a page of its own, as a submission would navigate away).
    const other = await context.newPage();
    await other.goto(`${base}/palukanos`);
    await other.locator('.proof.ok').waitFor();
    const form = await other.evaluate(() => new Promise((done) => {
      document.addEventListener('securitypolicyviolation', (e) => { if (e.violatedDirective.startsWith('form-action')) done('blocked'); });
      const f = document.createElement('form'); f.method = 'post'; f.action = '/palukanos?form'; document.body.append(f); f.submit(); setTimeout(() => done('not refused'), 2000);
    }));
    assert.equal(form, 'blocked');
    await other.close();
    await page.waitForTimeout(800);
    assert.ok(!hits.some((h) => h.startsWith('POST') || h.includes('beacon') || h.includes('form')), `something arrived: ${hits.filter((h) => !h.startsWith('GET')).join(', ')}`);
    await page.screenshot({path: path.join(shots, '50-palukanos.png'), fullPage: true});
  });

  // From here on the computer is "offline" and the server is watched: nothing more may be requested.
  await context.setOffline(true);
  const loaded = hits.length;

  await step('terms entered by hand: interest by period, to the cent', async () => {
    await page.getByLabel('Metinė palūkanų norma, %').fill('6,5');
    // The parties and the agreement's number and date are in sight; the day-count basis is folded away.
    for (const label of ['Paskolos davėjas', 'Paskolos gavėjas', 'Sutarties Nr.', 'Sutarties data']) assert.ok(await page.getByLabel(label).isVisible(), label);
    assert.equal(await page.getByLabel('Dienų skaičiavimo bazė').isVisible(), false);
    // Dates read year-month-day whatever the browser's language, and a year has four digits.
    assert.equal(await page.locator('input[type=date]').count(), 0);
    const asOf = page.getByLabel('Skaičiuoti iki (imtinai)');
    assert.match(await asOf.inputValue(), /^\d{4}-\d{2}-\d{2}$/); assert.equal(await asOf.getAttribute('placeholder'), 'MMMM-MM-DD');
    await asOf.fill(''); await asOf.pressSequentially('202612310');
    assert.equal(await asOf.inputValue(), '2026-12-31', 'typed digits get their dashes; nothing fits after the day');
    await asOf.fill('2026-13-45'); await asOf.blur();
    assert.equal(await asOf.evaluate((e) => e.validity.valid), false);
    await page.getByText('Nurodykite, iki kurios dienos skaičiuoti.').waitFor();
    await page.getByText('Papildomi nustatymai').click();
    await page.getByLabel('Dienų skaičiavimo bazė').selectOption('act365');
    await page.getByLabel('Skaičiuoti iki (imtinai)').fill('2026-12-31');
    const row = page.locator('.event').first();
    // The agreement's date becomes the payout date until another one is typed.
    await page.getByLabel('Sutarties data').fill('2026-03-02');
    assert.equal(await row.getByLabel('Data').inputValue(), '2026-03-02');
    await page.getByText('Data paimta iš sutarties datos').waitFor();
    await page.getByLabel('Sutarties data').fill('2026-03-03');
    assert.equal(await row.getByLabel('Data').inputValue(), '2026-03-03');
    await row.getByLabel('Data').fill('2026-03-10');
    await row.getByLabel('Suma').fill('50 000');
    assert.equal(await page.getByText('Data paimta iš sutarties datos').isVisible(), false);
    await page.getByLabel('Sutarties data').fill('2026-03-04');
    assert.equal(await row.getByLabel('Data').inputValue(), '2026-03-10', 'a date typed by the person is kept');
    // 10 March – 31 December inclusive: 297 days; 50 000 × 6,5 % × 297 / 365 = 2 644,52.
    assert.equal(norm(await tileOf(page, 'Priskaičiuota palūkanų')), '2 644,52 EUR');
    assert.equal(await tileOf(page, 'Dienų'), '297');
    assert.equal(norm(await tileOf(page, 'Negrąžinta paskolos')), '50 000,00 EUR');
    // A part repaid, the rate changed, interest paid: the same result as the program's own calculation.
    await page.getByRole('button', {name: '+ Grąžinimas'}).click();
    await page.locator('.event').nth(1).getByLabel('Data').fill('2026-06-30');
    await page.locator('.event').nth(1).getByLabel('Suma').fill('20000');
    await page.getByRole('button', {name: '+ Normos pakeitimas'}).click();
    await page.locator('.event').nth(2).getByLabel('Data').fill('2026-09-01');
    await page.locator('.event').nth(2).getByLabel('Nauja norma, %').fill('8');
    await page.getByRole('button', {name: '+ Palūkanų mokėjimas'}).click();
    await page.locator('.event').nth(3).getByLabel('Data').fill('2026-10-15');
    await page.locator('.event').nth(3).getByLabel('Suma').fill('500,00');
    const want = calcInterest({rate: '6.5', basis: 'act365', asOf: '2026-12-31', includeLastDay: true, includeEndDay: true, events: [
      {date: '2026-03-10', kind: 'disbursement', amount: '50000.00'}, {date: '2026-06-30', kind: 'repayment', amount: '20000.00'}, {date: '2026-09-01', kind: 'rate_change', rate: '8'}, {date: '2026-10-15', kind: 'interest_payment', amount: '500.00'}]});
    const lt = (v) => new Intl.NumberFormat('lt-LT', {minimumFractionDigits: 2}).format(Number(v)).replace(/\s/g, ' ');
    assert.equal(norm(await tileOf(page, 'Priskaičiuota palūkanų')), `${lt(want.interest)} EUR`);
    assert.equal(norm(await tileOf(page, 'Liko mokėti palūkanų')), `${lt(want.due)} EUR`);
    assert.equal(norm(await tileOf(page, 'Negrąžinta paskolos')), '30 000,00 EUR');
    assert.equal(await page.locator('tbody tr').count(), want.periods.length);
    // The repayment day earns interest only when ticked.
    await page.getByLabel(/Įskaičiuoti grąžinimo dieną/).uncheck();
    const without = calcInterest({...{rate: '6.5', basis: 'act365', asOf: '2026-12-31', includeEndDay: true}, includeLastDay: false, events: [
      {date: '2026-03-10', kind: 'disbursement', amount: '50000.00'}, {date: '2026-06-30', kind: 'repayment', amount: '20000.00'}, {date: '2026-09-01', kind: 'rate_change', rate: '8'}]});
    assert.equal(norm(await tileOf(page, 'Priskaičiuota palūkanų')), `${lt(without.interest)} EUR`);
    assert.notEqual(without.interest, want.interest);
    await page.screenshot({path: path.join(shots, '51-palukanos-rezultatas.png'), fullPage: true});
  });

  await step('what cannot be calculated is said plainly', async () => {
    await page.getByRole('button', {name: 'Išvalyti viską'}).click();
    await page.getByText('rezultatas atsiras čia').waitFor();
    await page.getByLabel('Metinė palūkanų norma, %').fill('abc');
    await page.getByText('Įrašykite metinę palūkanų normą.').waitFor();
    await page.getByLabel('Metinė palūkanų norma, %').fill('5');
    await page.locator('.event').first().getByLabel('Data').fill('2026-05-01');
    await page.locator('.event').first().getByLabel('Suma').fill('1000');
    await page.getByLabel('Skaičiuoti iki (imtinai)').fill('2026-04-01');
    await page.getByText('ankstesnė už pinigų gavimo dieną').waitFor();
    assert.equal(await page.locator('#excel').count(), 0);
  });

  for (const [file, kind] of [['sutartis.docx', 'DOCX'], ['sutartis.pdf', 'PDF']]) {
    await step(`an agreement (${kind}) is read in the page, offline: its terms fill the form and are marked with a star; the passages are folded away`, async () => {
      await page.getByRole('button', {name: 'Išvalyti viską'}).click();
      await page.locator('#file').setInputFiles(path.join(tmp, file));
      await page.locator('.doc-head', {hasText: file}).waitFor();
      assert.match(await page.locator('.doc-head').textContent(), new RegExp(kind));
      assert.equal(await page.getByLabel('Metinė palūkanų norma, %').inputValue(), '6,5', 'the annual rate, not the late-payment one');
      assert.equal(await page.getByLabel('Dienų skaičiavimo bazė').inputValue(), 'act365');
      assert.equal(await page.getByLabel('Grąžinimo terminas').inputValue(), '2027-03-01');
      assert.equal(await page.locator('.event').first().getByLabel('Suma').inputValue(), '50000,00');
      assert.equal(await page.getByLabel('Valiuta').inputValue(), 'EUR');
      assert.equal(await page.getByLabel('Paskolos davėjas').inputValue(), 'UAB „Skolintojas“');
      assert.equal(await page.getByLabel('Paskolos gavėjas').inputValue(), 'UAB „Gavėjas“');
      assert.equal(await page.getByLabel('Sutarties Nr.').inputValue(), 'PS-2026/07');
      assert.equal(await page.getByLabel('Sutarties data').inputValue(), '2026-03-02');
      // A star beside every value that came from the agreement – and none beside the others.
      for (const key of ['lender', 'borrower', 'contractNo', 'contractDate', 'rate', 'currency', 'maturity']) assert.ok(await page.locator(`[data-field=${key}] .star`).isVisible(), key);
      assert.equal(await page.locator('[data-field=asOf] .star').isVisible(), false);
      assert.equal(await page.locator('[data-field=rate].from-doc').count(), 1);
      assert.equal(await page.locator('.event').first().locator('.star').count(), 1, 'the amount only: the payout date is copied from the agreement\'s date, not read from it');
      assert.equal(await page.locator('.event').first().locator('input.read').count(), 1);
      assert.equal(await page.locator('.quote').count(), 0, 'no passages under the fields');
      // The passages are in one folded list.
      const quotes = page.locator('details.quotes');
      assert.equal(await quotes.getAttribute('open'), null);
      assert.equal(await quotes.locator('dd').first().isVisible(), false);
      await quotes.locator('summary').click();
      assert.match(await quotes.textContent(), /Metinė palūkanų norma„[^“]*6,5 % metinės palūkanos/);
      assert.match(await quotes.textContent(), /Paskolos suma„[^“]*50 000,00 EUR/);
      // The payout date is the agreement's date until corrected, and says so; the result is there at once.
      assert.equal(await page.locator('.event').first().getByLabel('Data').inputValue(), '2026-03-02');
      await page.getByText('Data paimta iš sutarties datos').waitFor();
      assert.ok(await page.locator('.tile').count() > 0);
      await page.locator('.event').first().getByLabel('Data').fill('2026-03-10');
      assert.equal(await page.locator('.event').first().locator('.star').count(), 1);
      assert.equal(await page.getByText('Data paimta iš sutarties datos').isVisible(), false);
      await page.getByLabel('Skaičiuoti iki (imtinai)').fill('2026-12-31');
      assert.equal(norm(await tileOf(page, 'Priskaičiuota palūkanų')), '2 644,52 EUR');
      // A value corrected by hand is no longer marked as read from the agreement.
      await page.getByLabel('Metinė palūkanų norma, %').fill('7');
      assert.equal(await page.locator('[data-field=rate].from-doc').count(), 0);
      assert.equal(await page.locator('[data-field=rate] .star').isVisible(), false);
      await page.getByLabel('Metinė palūkanų norma, %').fill('6,5');
      if (kind === 'PDF') await page.screenshot({path: path.join(shots, '52-palukanos-is-sutarties.png'), fullPage: true});
    });
  }

  await step('the Excel file is made in the page, offline, with formulas and the same total', async () => {
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#excel').click()]);
    assert.equal(download.suggestedFilename(), '2026-12-31 paskolos palukanos PS-2026-07.xlsx');
    const file = path.join(tmp, 'ataskaita.xlsx');
    await download.saveAs(file);
    const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(file);
    const ws = wb.getWorksheet('Palūkanos');
    assert.match(String(ws.getCell('A6').value), /Paskolos davėjas: UAB „Skolintojas“\. Paskolos gavėjas: UAB „Gavėjas“/);
    assert.match(String(ws.getCell('A7').value), /PS-2026\/07 \(2026-03-02\)/);
    assert.equal(ws.getCell('H6').value, 0.065);
    let total = null, formulas = 0;
    ws.eachRow((row) => { if (row.getCell(3).value === 'VISO:') total = row.getCell(10).value; row.eachCell((c) => { if (c.value && typeof c.value === 'object' && c.value.formula) formulas++; }); });
    assert.ok(total?.formula?.startsWith('SUM(J'), 'the total is a formula');
    assert.equal(Math.round(total.result * 100) / 100, 2644.52);
    assert.ok(formulas >= 5);
    await page.getByText('Failas sukurtas ir išsaugotas jūsų kompiuteryje.').waitFor();
  });

  await step('a scan, a picture and an old .doc are refused with a way forward; the form stays', async () => {
    await page.locator('#file').setInputFiles(path.join(tmp, 'skenuota.pdf'));
    await page.locator('.drop-note.error', {hasText: 'skenuota sutartis'}).waitFor();
    await page.locator('#file').setInputFiles(path.join(tmp, 'nuotrauka.jpg'));
    await page.locator('.drop-note.error', {hasText: 'Nuotraukos kol kas neskaitomos'}).waitFor();
    await page.locator('#file').setInputFiles({name: 'senas.doc', mimeType: 'application/msword', buffer: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0])});
    await page.locator('.drop-note.error', {hasText: '.docx arba PDF'}).waitFor();
    assert.equal(await page.getByLabel('Metinė palūkanų norma, %').inputValue(), '6,5');
    assert.equal(norm(await tileOf(page, 'Priskaičiuota palūkanų')), '2 644,52 EUR');
  });

  await step('the currency is taken from the agreement too, also one that is not in the list', async () => {
    const usd = 'PASKOLOS SUTARTIS Nr. 5\n2026 m. sausio 5 d.\nPaskolos davėjas suteikia Paskolos gavėjui 120 000 JAV dolerių paskolą. Mokamos 4 % metinės palūkanos.';
    await page.getByRole('button', {name: 'Išvalyti viską'}).click();
    await page.locator('#file').setInputFiles({name: 'usd.txt', mimeType: 'text/plain', buffer: Buffer.from(usd, 'utf8')});
    await page.locator('.doc-head', {hasText: 'usd.txt'}).waitFor();
    assert.equal(await page.getByLabel('Valiuta').inputValue(), 'USD');
    assert.ok(await page.locator('[data-field=currency] .star').isVisible());
    assert.equal(await page.locator('.event').first().locator('.unit').textContent(), 'USD');
    assert.match(norm(await tileOf(page, 'Negrąžinta paskolos')), /^120 000,00 USD$/);
    await page.locator('#file').setInputFiles({name: 'dkk.txt', mimeType: 'text/plain', buffer: Buffer.from(usd.replace('120 000 JAV dolerių', '300 000 DKK'), 'utf8')});
    await page.locator('.doc-head', {hasText: 'dkk.txt'}).waitFor();
    assert.equal(await page.getByLabel('Valiuta').inputValue(), 'DKK');
    await page.getByLabel('Valiuta').selectOption('EUR');
    assert.equal(await page.locator('[data-field=currency] .star').isVisible(), false);
    await page.screenshot({path: path.join(shots, '54-palukanos-valiuta.png'), fullPage: true});
  });

  await step('the agreement says which days count and when interest is paid: the first and the last day follow it', async () => {
    const text = 'PASKOLOS SUTARTIS Nr. D-1\n2026-01-10\nUAB „Alfa“, kodas 301111111, toliau – Paskolos davėjas, ir UAB „Beta“, kodas 302222222, toliau – Paskolos gavėjas.\nPaskolos davėjas suteikia Paskolos gavėjui 36 500,00 EUR paskolą. Mokamos 10 % metinės palūkanos, laikant, kad metai turi 365 dienas.\n'
      + 'Palūkanos skaičiuojamos nuo kitos dienos po paskolos išmokėjimo iki paskolos grąžinimo dienos (neįskaitytinai). Palūkanos mokamos kas mėnesį, iki kito mėnesio 10 d.';
    await page.getByRole('button', {name: 'Išvalyti viską'}).click();
    await page.locator('#file').setInputFiles({name: 'dienos.txt', mimeType: 'text/plain', buffer: Buffer.from(text, 'utf8')});
    await page.locator('.doc-head', {hasText: 'dienos.txt'}).waitFor();
    assert.equal(await page.locator('#f-firstday').isChecked(), false);
    assert.equal(await page.locator('#f-lastday').isChecked(), false);
    assert.equal(await page.locator('#f-payfreq').inputValue(), 'monthly');
    assert.equal(await page.locator('#f-payday').inputValue(), '10');
    // Folded away, but said in the fold's own line, with the star.
    const note = page.locator('#rules-note');
    assert.match(await note.textContent(), /išmokėjimo diena neįskaičiuojama, grąžinimo diena neįskaičiuojama, mokamos kas mėnesį iki 10 d\./);
    assert.ok(await note.locator('.star').isVisible());
    assert.match(await page.locator('.quotes').textContent(), /Išmokėjimo dienos įskaičiavimas/);
    // 36 500 at 10 % is 10.00 a day. Paid out on the 10th, counted from the 11th: 21 days of January, 28 of February.
    await page.getByLabel('Skaičiuoti iki (imtinai)').fill('2026-02-28');
    assert.match(norm(await tileOf(page, 'Priskaičiuota palūkanų')), /^490,00 EUR$/);
    const rows = page.locator('details.schedule tbody tr');
    assert.equal(await rows.count(), 2);
    assert.match(norm(await rows.nth(0).textContent()), /2026-01-10\s*2026-01-31\s*210,00\s*2026-02-10/);
    assert.match(norm(await rows.nth(1).textContent()), /2026-02-01\s*2026-02-28\s*280,00\s*2026-03-10/);
    // Set by hand, the payout day counts again and the star goes.
    await page.locator('details.more').evaluate((d) => { d.open = true; });
    await page.locator('#f-firstday').check();
    assert.match(norm(await tileOf(page, 'Priskaičiuota palūkanų')), /^500,00 EUR$/);
    assert.equal(await page.locator('[data-field=firstDay] .star').isVisible(), false);
    await page.locator('#f-from').fill('2026-02-01');
    assert.match(norm(await tileOf(page, 'Priskaičiuota palūkanų')), /^280,00 EUR$/);
    await page.screenshot({path: path.join(shots, '55-palukanos-dienos.png'), fullPage: true});
  });

  await step('a bank statement dropped in: the loan\'s money is picked out, the rest is left, and the calculation follows the real dates', async () => {
    const ntry = (amt, dir, date, role, name, text) => `<Ntry><Amt Ccy="EUR">${amt}</Amt><CdtDbtInd>${dir}</CdtDbtInd><Sts>BOOK</Sts><BookgDt><Dt>${date}</Dt></BookgDt><NtryDtls><TxDtls><RltdPties><${role}><Nm>${name}</Nm></${role}></RltdPties><RmtInf><Ustrd>${text}</Ustrd></RmtInf></TxDtls></NtryDtls></Ntry>`;
    const xml = `<?xml version="1.0" encoding="UTF-8"?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02"><BkToCstmrStmt><Stmt><Id>1</Id><Acct><Id><IBAN>LT121000011101001000</IBAN></Id><Ccy>EUR</Ccy></Acct>`
      + ntry('36500.00', 'CRDT', '2026-01-14', 'Dbtr', 'ALFA, UAB', 'Paskola pagal sutartį D-1') + ntry('170.00', 'DBIT', '2026-02-10', 'Cdtr', 'UAB &quot;Alfa&quot;', 'Palūkanos už sausį') + ntry('121.00', 'DBIT', '2026-02-12', 'Cdtr', 'UAB Alfa', 'Sąskaita faktūra ALF 123')
      + ntry('16500.00', 'DBIT', '2026-02-20', 'Cdtr', 'UAB Alfa', 'Dalinis paskolos grąžinimas') + ntry('89.90', 'DBIT', '2026-02-03', 'Cdtr', 'Telia Lietuva, AB', 'Už ryšio paslaugas') + '</Stmt></BkToCstmrStmt></Document>';
    await page.locator('#f-from').fill('');
    await page.locator('#statement').setInputFiles({name: 'israsas.xml', mimeType: 'text/xml', buffer: Buffer.from(xml, 'utf8')});
    const box = page.locator('#statement-result');
    await box.locator('.doc-head', {hasText: 'israsas.xml'}).waitFor();
    assert.match(await box.textContent(), /Atrinkta 4 iš 5 operacijų\. Išrašas – paskolos gavėjo sąskaitos/);
    const moves = box.locator('table.moves tbody tr');
    assert.deepEqual(await moves.evaluateAll((trs) => trs.map((tr) => [tr.querySelector('input').checked, tr.cells[1].textContent, tr.querySelector('select').value])),
      [[true, '2026-01-14', 'disbursement'], [true, '2026-02-10', 'interest_payment'], [false, '2026-02-12', 'repayment'], [true, '2026-02-20', 'repayment']]);
    assert.match(await moves.nth(2).textContent(), /Paskirtyje paskola nepaminėta/);
    assert.ok(!/Telia/.test(await box.textContent()));
    assert.ok(await box.locator('.table-wrap').evaluate((w) => w.scrollWidth <= w.clientWidth + 1), 'the whole table is in sight, the kind column too');
    await page.screenshot({path: path.join(shots, '56-palukanos-israsas.png'), fullPage: true});
    await page.getByRole('button', {name: 'Perkelti pažymėtas į pinigų judėjimą (3)'}).click();
    assert.equal(await box.isVisible(), false);
    assert.deepEqual(await page.locator('.event').evaluateAll((els) => els.map((e) => [e.querySelector('select').value, e.querySelector('.date-input').value, e.querySelectorAll('input')[e.querySelectorAll('input').length - 1].value])),
      [['disbursement', '2026-01-14', '36500,00'], ['interest_payment', '2026-02-10', '170,00'], ['repayment', '2026-02-20', '16500,00']]);
    // The payout day counts (ticked in the step before), the repayment day does not: 14 Jan – 19 Feb on 36 500, then 9 days on 20 000.
    const expected = calcInterest({events: [{date: '2026-01-14', kind: 'disbursement', amount: '36500.00'}, {date: '2026-02-20', kind: 'repayment', amount: '16500.00'}, {date: '2026-02-10', kind: 'interest_payment', amount: '170.00'}],
      rate: '10', basis: 'act365', asOf: '2026-02-28', includeLastDay: false, includeEndDay: true});
    assert.equal(expected.interest, '419.32');
    assert.match(norm(await tileOf(page, 'Priskaičiuota palūkanų')), /^419,32 EUR$/);
    assert.match(norm(await tileOf(page, 'Sumokėta palūkanų')), /^170,00 EUR$/);
    assert.match(norm(await tileOf(page, 'Negrąžinta paskolos')), /^20 000,00 EUR$/);
    // A CSV of the lender's account: the same loan seen from the other side.
    const csv = '"Data";"Gavėjas/Mokėtojas";"Paaiškinimai";"Suma";"Valiuta";"D/K"\n"2026-01-14";"UAB Beta";"Paskolos suteikimas pagal sutartį D-1";"36500,00";"EUR";"D"\n"2026-02-20";"UAB Beta";"Paskolos grąžinimas";"16 500,00";"EUR";"K"\n"2026-02-21";"Kitas, UAB";"Nuoma";"100,00";"EUR";"D"\n';
    await page.locator('#statement').setInputFiles({name: 'davejo.csv', mimeType: 'text/csv', buffer: Buffer.from(csv, 'utf8')});
    await box.locator('.doc-head', {hasText: 'davejo.csv'}).waitFor();
    assert.match(await box.textContent(), /Atrinkta 2 iš 3 operacijų\. Išrašas – paskolos davėjo sąskaitos/);
    assert.deepEqual(await moves.evaluateAll((trs) => trs.map((tr) => tr.querySelector('select').value)), ['disbursement', 'repayment']);
    await page.getByRole('button', {name: 'Pamiršti išrašą'}).click();
    // Not a statement at all.
    await page.locator('#statement').setInputFiles({name: 'ne-israsas.txt', mimeType: 'text/plain', buffer: Buffer.from('Laba diena, čia ne išrašas.', 'utf8')});
    await page.locator('.drop-small .drop-note.error').waitFor();
    assert.match(await page.locator('.drop-small .drop-note').textContent(), /nerasta banko operacijų/i);
  });

  await step('nothing was requested after the page had loaded, and nothing is kept', async () => {
    assert.equal(hits.length, loaded, `requests after load: ${hits.slice(loaded).join(', ')}`);
    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length + document.cookie.length), 0);
    assert.deepEqual(await page.evaluate(async () => (await indexedDB.databases?.())?.length ?? 0), 0);
  });

  await context.setOffline(false);
  await step('on a phone the page keeps its shape', async () => {
    const phone = await browser.newContext({locale: 'lt-LT', viewport: {width: 390, height: 800}, isMobile: true});
    const p = await phone.newPage();
    await p.goto(`${base}/palukanos`);
    await p.locator('.proof.ok').waitFor();
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no sideways scrolling');
    await p.screenshot({path: path.join(shots, '53-palukanos-telefone.png'), fullPage: true});
    await phone.close();
  });

  assert.deepEqual(errors, [], `page errors:\n${errors.join('\n')}`);
  console.log(results.join('\n'));
  console.log(`Interest calculator browser test passed. Screenshots: ${shots}`);
} catch (e) {
  console.log(results.join('\n'));
  console.error('Interest calculator browser test FAILED:', e.message);
  process.exitCode = 1;
} finally { await browser.close(); server.close(); await fs.rm(tmp, {recursive: true, force: true}); }
