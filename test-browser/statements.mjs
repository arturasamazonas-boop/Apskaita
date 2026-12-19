// Browser check of the financial statement forms page: form, previous-period entry, PDF download.
// Usage: node test-browser/statements.mjs [screenshot-dir]
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {startTestApp} from '../test/helpers.mjs';
const out = process.argv[2];
const t = await startTestApp({config: {openAccess: true}});
const acc = await t.client('accountant').login();
const post = (date, description, lines) => acc.post('/api/journal', {date, description, lines});
await post('2025-01-10', 'Kapitalas', [{account: '2710', debit: '2500'}, {account: '3011', credit: '2500'}]);
await post('2025-06-30', 'Pardavimas', [{account: '2410', debit: '1210'}, {account: '5001', credit: '1000'}, {account: '4492', credit: '210'}]);
await post('2026-03-01', 'Pardavimas', [{account: '2710', debit: '900'}, {account: '5000', credit: '900'}]);
await post('2026-04-30', 'Nuoma', [{account: '6300', debit: '300'}, {account: '443', credit: '300'}]);
const browser = await chromium.launch(process.env.PW_CHROMIUM ? {executablePath: process.env.PW_CHROMIUM} : {});
const errors = [];
try {
  const page = await browser.newPage({viewport: {width: 1366, height: 900}, acceptDownloads: true});
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(t.base + '/#/apzvalga'); await page.waitForSelector('.menubar');
  await page.click('.menu-top:text("Ataskaitos")');
  await page.getByRole('menuitem', {name: 'Sutrumpintas balansas (2 priedas)'}).click();
  await page.waitForSelector('.fs-table');
  await page.fill('input.date-input >> nth=0', '2026-06-30'); await page.dispatchEvent('input.date-input >> nth=0', 'change');
  await page.waitForFunction(() => document.querySelector('.fs-title')?.textContent.startsWith('2026-06-30'));
  assert.match(await page.textContent('.issue-ok'), /Turtas lygus/);
  if (out) await page.screenshot({path: `${out}/1-balansas.png`, fullPage: true});
  // Leaving the date field reloads the form once more; the amounts are typed after that.
  await page.locator('h1').click(); await page.waitForTimeout(600);
  await page.click('button:text("Įvesti praėjusio laikotarpio sumas ranka")');
  await page.fill('input[aria-label="4. Pinigai ir pinigų ekvivalentai praėjęs laikotarpis"]', '5000');
  await page.click('button:text("Išsaugoti praėjusio laikotarpio sumas")');
  await page.waitForSelector('td.fs-manual');
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('button:text("Atsisiųsti PDF")')]);
  assert.match(download.suggestedFilename(), /^balansas-sutrumpintas_2026-06-30\.pdf$/);
  await page.goto(t.base + '/#/finansines/pelno-nuostoliu-trumpa?from=2026-01-01&to=2026-12-31');
  await page.waitForFunction(() => document.querySelector('.fs-title')?.textContent.includes('PELNO'));
  if (out) await page.screenshot({path: `${out}/2-pn-trumpa.png`, fullPage: true});
  // Second-level menu: Ataskaitos → Kitos ataskaitos ▸ → Skolų suderinimo aktas (mouse), and keyboard navigation into it.
  await page.click('.menu-top:text("Ataskaitos")');
  await page.hover('.menu-subtoggle:has-text("Kitos ataskaitos")');
  await page.getByRole('menuitem', {name: 'Apyvartos žiniaraštis (bandomasis balansas)'}).waitFor();
  if (out) await page.screenshot({path: `${out}/3-submenu.png`});
  await page.getByRole('menuitem', {name: 'Skolų suderinimo aktas'}).click();
  await page.waitForSelector('h1:has-text("Skolų suderinimo aktas")');
  await page.focus('.menu-top:text("Ataskaitos")'); await page.keyboard.press('ArrowDown');
  for (let i = 0; i < 20 && !(await page.evaluate(() => document.activeElement.classList.contains('menu-subtoggle'))); i++) await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Apyvartos žiniaraštis (bandomasis balansas)');
  await page.keyboard.press('ArrowLeft');
  assert.match(await page.evaluate(() => document.activeElement.textContent), /Kitos ataskaitos/);
  await page.keyboard.press('Escape');
  await page.goto(t.base + '/#/finansines/pinigu-srautai?from=2026-01-01&to=2026-12-31');
  await page.waitForFunction(() => document.querySelector('.fs-title')?.textContent.includes('PINIGŲ'));
  assert.match(await page.textContent('.issue-ok'), /Pinigų srautų suma/);
  if (out) await page.screenshot({path: `${out}/4-pinigu-srautai.png`, fullPage: true});
  await page.goto(t.base + '/#/finansines/nuosavo-kapitalo-pokyciai?to=2026-12-31');
  await page.waitForSelector('.fs-matrix');
  if (out) await page.screenshot({path: `${out}/5-nuosavas-kapitalas.png`, fullPage: true});
  // A low window (laptop with zoom): the long Ataskaitos list scrolls and the submenu at its bottom stays fully on screen.
  const low = await browser.newPage({viewport: {width: 1366, height: 620}});
  await low.goto(t.base + '/#/apzvalga'); await low.waitForSelector('.menubar');
  await low.click('.menu-top:text("Ataskaitos")');
  await low.hover('.menu-subtoggle:has-text("Kitos ataskaitos")');
  await low.getByRole('menuitem', {name: 'Mokėjimų suvestinė'}).waitFor();
  const fit = await low.evaluate(() => {
    const top = document.querySelector('.menu-top[aria-expanded="true"] + .menu-list').getBoundingClientRect();
    const sub = document.querySelector('.menu-subtoggle[aria-expanded="true"] + .menu-sub').getBoundingClientRect();
    return {list: top.bottom <= innerHeight, sub: sub.top >= 0 && sub.bottom <= innerHeight && sub.left >= 0 && sub.right <= innerWidth};
  });
  assert.deepEqual(fit, {list: true, sub: true}, 'drop-down and submenu inside the window');
  if (out) await low.screenshot({path: `${out}/3b-submenu-low-window.png`});
  await low.getByRole('menuitem', {name: 'Mokėjimų suvestinė'}).click();
  await low.waitForSelector('h1');
  await low.close();
  const m = await browser.newPage({viewport: {width: 390, height: 800}});
  await m.goto(t.base + '/#/apzvalga'); await m.click('.nav-toggle'); await m.click('.menu-top:text("Ataskaitos")'); await m.click('.menu-subtoggle');
  await m.getByRole('menuitem', {name: 'Kasos knyga (272)'}).waitFor();
  assert.equal(await m.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
  if (out) await m.screenshot({path: `${out}/6-mobile-submenu.png`});
  console.log('statements UI: OK');
} finally { await browser.close(); await t.close(); console.log('errors:', JSON.stringify(errors)); }
