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
