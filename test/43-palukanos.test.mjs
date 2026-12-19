// The public interest calculator (/palukanos): what the server hands out for it, and that it receives nothing.
// What the page does with it is checked in a browser: test-browser/palukanos.mjs.
import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import {handlePalukanos, PALUKANOS_CSP} from '../src/tools/palukanos.mjs';
import {parseLoanContract} from '../src/loans/contract-parser.mjs';

let server, base, passed = 0;
before(async () => {
  server = http.createServer((req, res) => handlePalukanos(req, res).then((done) => { if (!done) { passed++; res.writeHead(418); res.end('the program'); } }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.close());

test('the page is served with a policy that lets the browser send nothing, and is public', async () => {
  const r = await fetch(`${base}/palukanos`);
  assert.equal(r.status, 200); assert.match(r.headers.get('content-type'), /text\/html/);
  const csp = r.headers.get('content-security-policy');
  assert.equal(csp, PALUKANOS_CSP);
  for (const rule of ["default-src 'none'", "connect-src 'none'", "form-action 'none'", "script-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "object-src 'none'"]) assert.ok(csp.split('; ').includes(rule), rule);
  assert.ok(!/unsafe-inline|unsafe-eval|https?:|\*/.test(csp), 'no exceptions in the policy');
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(r.headers.get('set-cookie'), null, 'no cookie is set');
  const html = await r.text();
  assert.match(html, /<script type="module" src="\/palukanos\/app\.mjs">/);
  // Nothing in the page points anywhere else: no outside scripts, styles, fonts, images or analytics.
  assert.deepEqual([...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]).filter((u) => !u.startsWith('/palukanos/') && !u.startsWith('data:')), []);
  assert.ok(!/<form\b|<iframe\b|\son[a-z]+="/i.test(html), 'no forms, frames or inline handlers');
  assert.equal((await fetch(`${base}/palukanos/`)).status, 200);
});

test('only a fixed list of files is handed out, each under the same policy', async () => {
  const html = await (await fetch(`${base}/palukanos`)).text();
  const seen = new Set(), queue = [...html.matchAll(/(?:src|href)="(\/palukanos\/[^"]+)"/g)].map((m) => m[1]);
  while (queue.length) {
    const u = queue.shift();
    if (seen.has(u)) continue;
    seen.add(u);
    const r = await fetch(base + u);
    assert.equal(r.status, 200, u);
    assert.equal(r.headers.get('content-security-policy'), PALUKANOS_CSP, u);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    const body = await r.text();
    if (!u.endsWith('.mjs') || u.includes('/vendor/')) continue;
    // The page's own modules load only other listed files: nothing from the server's side (database, files, network).
    assert.ok(!/from\s+['"]node:|require\(/.test(body), `${u} needs the server`);
    for (const m of body.matchAll(/(?:^|\n)\s*import\s[^'"]*?from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      const spec = m[1] || m[2];
      if (spec === 'exceljs') continue;   // the server's own way to the Excel library, never taken in a browser
      assert.ok(spec.startsWith('/palukanos/') || spec.startsWith('.'), `${u} imports ${spec}`);
      queue.push(new URL(spec, base + u).pathname);
    }
  }
  for (const need of ['/palukanos/app.mjs', '/palukanos/read.mjs', '/palukanos/lib/loans/interest.mjs', '/palukanos/lib/loans/contract-parser.mjs', '/palukanos/lib/loans/interest-report.xlsx.mjs', '/palukanos/lib/lib/money.mjs', '/palukanos/lib/lib/errors.mjs', '/palukanos/vendor/pdf.min.mjs'])
    assert.ok(seen.has(need), `${need} is reached from the page`);
  assert.equal((await fetch(`${base}/palukanos/vendor/pdf.worker.min.mjs`)).status, 200);
  for (const u of ['/palukanos/lib/db.mjs', '/palukanos/lib/config.mjs', '/palukanos/../package.json', '/palukanos/lib/loans/../../db.mjs', '/palukanos/%2e%2e/src/db.mjs', '/palukanos/vendor/exceljs.js', '/palukanos/.env', '/palukanos/lib/loans/accrual.mjs']) {
    const r = await fetch(base + u);
    assert.ok(r.status === 404 || r.status === 418, `${u} → ${r.status}`);
    assert.ok(!(await r.text()).includes('DATABASE_URL'));
  }
});

test('the page receives nothing: no uploads, no data in any form', async () => {
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const r = await fetch(`${base}/palukanos`, {method, body: method === 'DELETE' ? undefined : 'sutartis'});
    assert.equal(r.status, 405, method); assert.equal(r.headers.get('allow'), 'GET, HEAD');
  }
  assert.equal((await fetch(`${base}/palukanos/app.mjs`, {method: 'POST', body: 'x'})).status, 405);
  const head = await fetch(`${base}/palukanos`, {method: 'HEAD'});
  assert.equal(head.status, 200); assert.equal(await head.text(), '');
  // Unchanged files are not sent again.
  const first = await fetch(`${base}/palukanos/app.css`);
  assert.equal((await fetch(`${base}/palukanos/app.css`, {headers: {'if-none-match': first.headers.get('etag')}})).status, 304);
});

test('everything else is left to the program', async () => {
  const before = passed;
  for (const u of ['/', '/palukanosx', '/api/me', '/c/demo/', '/mcp']) assert.equal((await fetch(base + u)).status, 418, u);
  assert.equal(passed, before + 5);
});

test('the reader names both parties of an agreement, whoever asks', () => {
  const text = 'PASKOLOS SUTARTIS Nr. P-7\n2026-02-01\nUAB „Šaltinis“, kodas 301111111, toliau – Paskolos davėjas, ir MB „Upė“, kodas 302222222, toliau – Paskolos gavėjas.\nPaskolos davėjas suteikia Paskolos gavėjui 10 000 EUR paskolą. Mokamos 5 % metinės palūkanos.';
  const {fields, evidence} = parseLoanContract(text, {});
  assert.deepEqual(fields.lender, {name: 'UAB „Šaltinis“', code: '301111111'});
  assert.deepEqual(fields.borrower, {name: 'MB „Upė“', code: '302222222'});
  assert.ok(evidence.lender && evidence.borrower);
  assert.equal(fields.principal, '10000.00'); assert.equal(fields.rate, '5');
  // Inside the program the company's own code still decides the direction.
  assert.equal(parseLoanContract(text, {company_code: '302222222'}).fields.direction, 'received');
});

test('the files of the calculator are in the container image', async () => {
  const docker = await fs.readFile(new URL('../Dockerfile', import.meta.url), 'utf8');
  for (const dir of ['src', 'public']) assert.match(docker, new RegExp(`^COPY ${dir} \\./${dir}$`, 'm'));
  assert.match(docker, /npm ci --omit=dev/, 'the libraries served to the page are production dependencies');
  const pkg = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
  for (const dep of ['exceljs', 'jszip', 'pdfjs-dist']) assert.ok(pkg.dependencies[dep], dep);
});
