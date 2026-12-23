// Browser test (Chromium via Playwright) of the home page: status rows with colours, a row that opens, a return marked
// as filed from its row, and the company's own choice of rows.
// Run: node test-browser/overview.mjs [screenshot dir]
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {chromium} from 'playwright';
import {startTestApp} from '../test/helpers.mjs';
import {ROOT} from '../src/config.mjs';

const shots = process.argv[2] || process.env.SCREENSHOT_DIR || path.join(ROOT, 'var', 'screenshots');
await fs.mkdir(shots, {recursive: true});
const t = await startTestApp();
const browser = await chromium.launch(process.env.PW_CHROMIUM ? {executablePath: process.env.PW_CHROMIUM} : {});
const errors = [], results = [];
const step = async (name, fn) => { const t0 = Date.now(); await fn(); results.push(`✓ ${name} (${Date.now() - t0} ms)`); };
try {
  await t.app.pool.query(`UPDATE company_settings SET vat_registered=true WHERE id=1`);
  // The books begin a few months back, so there are returns to be late with.
  const api = await t.client('admin').login();
  const pay = (await t.app.pool.query(`SELECT code FROM accounts WHERE system_role='payable'`)).rows[0].code;
  const began = new Date(Date.now() - 150 * 86400000).toISOString().slice(0, 10);
  assert.equal((await api.post('/api/journal', {date: began, description: 'Pirmas įrašas', lines: [{account: '272', debit: '10.00'}, {account: pay, credit: '10.00'}]})).status, 200);
  const ctx = await browser.newContext({viewport: {width: 1400, height: 950}, locale: 'lt-LT'});
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(t.base + '/');
  await page.getByLabel('El. paštas').fill('admin@test.lt');
  await page.getByLabel('Slaptažodis').fill('test-slaptazodis-123');
  await page.getByRole('button', {name: 'Prisijungti'}).click();
  await page.getByRole('heading', {name: 'Apžvalga'}).waitFor();
  const rows = page.locator('.status-row');

  await step('rows with a colour each; no sales figures', async () => {
    await rows.first().waitFor();
    assert.ok(await rows.count() >= 5);
    const classes = await rows.evaluateAll((els) => els.map((e) => e.className));
    assert.ok(classes.every((c) => /lvl-(ok|warn|error)/.test(c)), classes.join());
    assert.ok(!/Pardavimai\b.*EUR/.test(await page.locator('#overview').textContent()));
    assert.match(await page.locator('.status-summary').textContent(), /Vėluoja: \d+.*Reikia padaryti: \d+.*Tvarkoje: \d+/);
    assert.equal(await page.locator('.cards .stat').count(), 0, 'the old cards are gone');
  });

  await step('a row opens to show what is behind it, and a return is marked as filed there', async () => {
    const vat = page.locator('.status-row[data-key="filing:FR0600"]');
    assert.match(await vat.getAttribute('class'), /lvl-error/, 'nothing filed yet');
    assert.equal(await vat.locator('.status-body').isVisible(), false);
    await vat.locator('.status-head').click();
    await vat.locator('.status-body').waitFor();
    const before = await vat.locator('.status-items li').first().textContent();
    assert.match(before, /Už \d{4}-\d{2}/);
    await vat.locator('.status-items button').first().click();
    await page.getByRole('button', {name: 'Išsaugoti'}).click();
    await page.waitForFunction((was) => { const li = document.querySelector('.status-row[data-key="filing:FR0600"] .status-items li'); return li && li.textContent !== was; }, before);
    assert.equal(await vat.locator('.status-body').isVisible(), true, 'the row stays open after the change');
    await page.screenshot({path: path.join(shots, '60-apzvalga.png'), fullPage: true});
  });

  await step('the company hides a row, moves another to the top and changes a limit', async () => {
    await page.locator('#overview-customise').click();
    const picker = page.locator('.row-picker li');
    const lock = picker.filter({hasText: 'Laikotarpis užrakintas iki'});
    await lock.locator('input[type=checkbox]').uncheck();
    const checks = picker.filter({hasText: 'Reikalinga patikra'});
    for (let i = 0; i < 4; i++) { const up = page.locator('.row-picker li', {hasText: 'Reikalinga patikra'}).getByRole('button', {name: /aukštyn/}); if (await up.isDisabled()) break; await up.click(); }
    assert.ok(await checks.count() === 1);
    await page.getByText('Terminai, pagal kuriuos keičiasi spalvos').click();
    await page.getByLabel('Deklaracijos: geltona, kai iki termino lieka (d.)').fill('14');
    await page.screenshot({path: path.join(shots, '61-apzvalga-tvarkyti.png')});
    await page.getByRole('button', {name: 'Išsaugoti'}).click();
    await page.waitForFunction(() => !document.querySelector('.status-row[data-key="lock"]'));
    assert.equal(await rows.first().getAttribute('data-key'), 'checks');
    assert.equal((await t.app.pool.query('SELECT overview_settings FROM company_settings WHERE id=1')).rows[0].overview_settings.limits.soonDays, 14);
    // And back.
    await page.locator('#overview-customise').click();
    await page.getByRole('button', {name: 'Grąžinti numatytąsias'}).click();
    await page.locator('.status-row[data-key="lock"]').waitFor();
  });

  await step('the reminder page opens from the menu and says when nobody is late', async () => {
    await page.goto(t.base + '/#/priminimas');
    await page.getByRole('heading', {name: 'Priminimas skolininkui'}).waitFor();
    await page.getByText('pradelstų pirkėjų sąskaitų nėra').waitFor();
    assert.equal(await page.getByLabel('Delspinigiai, % už dieną').inputValue(), '0,02');
    await page.goto(t.base + '/#/apzvalga'); await rows.first().waitFor();
  });

  await step('on a phone the rows stack and nothing runs off the screen', async () => {
    await page.setViewportSize({width: 390, height: 800});
    await rows.first().waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    await page.screenshot({path: path.join(shots, '62-apzvalga-telefone.png')});
  });
  assert.deepEqual(errors, []);
  console.log(results.join('\n'));
  console.log('Overview browser test passed.');
} catch (e) {
  console.error(results.join('\n'));
  console.error('FAILED:', e.stack || e.message, errors.length ? `\nbrowser errors:\n${errors.join('\n')}` : '');
  process.exitCode = 1;
} finally {
  await browser.close();
  await t.close();
}
