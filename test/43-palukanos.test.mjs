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

test('which days count: the payout day, the repayment day and a later start, as the agreement says', async () => {
  const {calcInterest} = await import('../src/loans/interest.mjs');
  // 36 500 at 10 % (actual/365) is exactly 10.00 a day.
  const events = [{date: '2025-01-10', kind: 'disbursement', amount: '36500.00'}, {date: '2025-01-20', kind: 'repayment', amount: '36500.00'}];
  const run = (o) => { const c = calcInterest({events, rate: '10', basis: 'act365', asOf: '2025-01-31', includeEndDay: true, ...o}); return [c.days, c.interest, c.periods[0]?.from, c.periods[0]?.to]; };
  assert.deepEqual(run({}), [10, '100.00', '2025-01-10', '2025-01-19']);
  assert.deepEqual(run({includeFirstDay: false}), [9, '90.00', '2025-01-11', '2025-01-19']);
  assert.deepEqual(run({includeLastDay: true}), [11, '110.00', '2025-01-10', '2025-01-20']);
  assert.deepEqual(run({includeFirstDay: false, includeLastDay: true}), [10, '100.00', '2025-01-11', '2025-01-20']);
  assert.deepEqual(run({interestFrom: '2025-01-15'}), [5, '50.00', '2025-01-15', '2025-01-19']);
  // Paid out and repaid on one day, neither day counted: nothing, and no false "repaid more than lent".
  const same = calcInterest({events: [{date: '2025-01-10', kind: 'disbursement', amount: '100.00'}, {date: '2025-01-10', kind: 'repayment', amount: '100.00'}], rate: '10', asOf: '2025-01-31', includeFirstDay: false, includeEndDay: true});
  assert.equal(same.interest, '0.00'); assert.deepEqual(same.issues, []);
  assert.match(calcInterest({events: [{date: '2025-01-10', kind: 'disbursement', amount: '100.00'}, {date: '2025-01-12', kind: 'repayment', amount: '150.00'}], rate: '10', asOf: '2025-01-31'}).issues[0], /Grąžinta daugiau.*2025-01-12/);
});

test('the reader finds the day rules and the interest payment terms, each tied to its own day', () => {
  const base = 'PASKOLOS SUTARTIS Nr. PS-7. Sudaryta 2025-01-10. UAB „Alfa“, kodas 111111111, toliau – Paskolos davėjas, ir UAB „Beta“, kodas 222222222, toliau – Paskolos gavėjas. Paskolos davėjas suteikia Paskolos gavėjui 50 000,00 EUR paskolą. Už naudojimąsi paskola mokamos 8 % metinės palūkanos. ';
  const read = (tail) => { const f = parseLoanContract(base + tail, {}).fields; return [f.includeFirstDay, f.includeLastDay, f.interestFrom, f.interestPayment?.frequency, f.interestPayment?.day ?? undefined]; };
  assert.deepEqual(read('Palūkanos skaičiuojamos nuo kitos dienos po paskolos išmokėjimo iki paskolos grąžinimo dienos (įskaitytinai). Palūkanos mokamos kas mėnesį, iki kito mėnesio 10 d. Už pavėluotą mokėjimą mokami 0,05 % delspinigiai.'), [false, true, undefined, 'monthly', 10]);
  assert.deepEqual(read('Palūkanos skaičiuojamos nuo paskolos išmokėjimo dienos (imtinai) iki grąžinimo dienos (neįskaitytinai). Palūkanos sumokamos kartu su paskolos grąžinimu.'), [true, false, undefined, 'maturity', undefined]);
  assert.deepEqual(read('Paskolos išmokėjimo diena į palūkanų skaičiavimą neįskaičiuojama, o paskolos grąžinimo diena įskaičiuojama.'), [false, true, undefined, undefined, undefined]);
  assert.deepEqual(read('Palūkanos pradedamos skaičiuoti nuo 2025-03-01. Paskolos gavėjas palūkanas moka kas ketvirtį iki 15 dienos.'), [undefined, undefined, '2025-03-01', 'quarterly', 15]);
  assert.deepEqual(read('Interest shall accrue from the day following the disbursement to but excluding the date of repayment. Interest is payable quarterly.'), [false, false, undefined, 'quarterly', undefined]);
  // Nothing said – nothing claimed; the rate and the amount are still the loan's, not the penalty's.
  assert.deepEqual(read('Paskola grąžinama iki 2026-01-10. Už pavėluotą mokėjimą mokami 0,05 % delspinigiai, kurie mokami kas mėnesį.'), [undefined, undefined, undefined, undefined, undefined]);
  const r = parseLoanContract(base + 'Palūkanos skaičiuojamos nuo kitos dienos po paskolos išmokėjimo.', {});
  assert.equal(r.fields.rate, '8'); assert.equal(r.fields.principal, '50000.00');
  assert.match(r.evidence.includeFirstDay, /nuo kitos dienos po paskolos išmokėjimo/);
});

test('a bank statement: the loan\'s movements are picked out and named, from either side of the loan', async () => {
  const {readStatementText, fromTable, pickLoanMoves, parseDay} = await import('../src/loans/statement.mjs');
  const ntry = (amt, dir, date, role, name, text) => `<Ntry><Amt Ccy="EUR">${amt}</Amt><CdtDbtInd>${dir}</CdtDbtInd><Sts>BOOK</Sts><BookgDt><Dt>${date}</Dt></BookgDt><NtryDtls><TxDtls><RltdPties><${role}><Nm>${name}</Nm></${role}></RltdPties><RmtInf><Ustrd>${text}</Ustrd></RmtInf></TxDtls></NtryDtls></Ntry>`;
  const xml = '<?xml version="1.0"?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02"><BkToCstmrStmt><Stmt><Acct><Ccy>EUR</Ccy></Acct>'
    + ntry('50000.00', 'CRDT', '2025-01-14', 'Dbtr', 'ALFA, UAB', 'Paskola pagal sutarti PS-7') + ntry('333.33', 'DBIT', '2025-02-10', 'Cdtr', 'UAB &quot;Alfa&quot;', 'Palūkanos už sausį') + ntry('121.00', 'DBIT', '2025-02-12', 'Cdtr', 'UAB Alfa', 'Sąskaita faktūra ALF 123')
    + ntry('20500.00', 'DBIT', '2025-06-30', 'Cdtr', 'UAB Alfa', 'Paskolos ir palūkanų grąžinimas') + ntry('89.90', 'DBIT', '2025-03-01', 'Cdtr', 'Telia Lietuva, AB', 'Už ryšio paslaugas')
    + '<Ntry><Amt Ccy="EUR">5.00</Amt><CdtDbtInd>DBIT</CdtDbtInd><Sts>PDNG</Sts><BookgDt><Dt>2025-07-01</Dt></BookgDt></Ntry></Stmt></BkToCstmrStmt></Document>';
  const st = readStatementText(xml);
  assert.equal(st.format, 'camt.053 (XML)'); assert.equal(st.rows.length, 5, 'a pending entry is not money that moved');
  const terms = {lender: 'UAB „Alfa“', borrower: 'UAB „Beta“', principal: '50000.00', contractNo: 'PS-7'};
  const p = pickLoanMoves(st.rows, terms);
  assert.equal(p.side, 'borrower'); assert.equal(p.other, 1);
  assert.deepEqual(p.moves.map((m) => [m.date, m.amount, m.kind, m.selected]), [['2025-01-14', '50000.00', 'disbursement', true], ['2025-02-10', '333.33', 'interest_payment', true], ['2025-02-12', '121.00', 'repayment', false], ['2025-06-30', '20500.00', 'repayment', true]]);
  assert.match(p.moves[2].why, /nepaminėta/); assert.match(p.moves[3].why, /išskaidykite/);
  // The person says it is the lender's statement: the same rows read the other way round.
  assert.equal(pickLoanMoves(st.rows, {...terms, side: 'lender'}).side, 'lender');
  // No names given: the words of the payments and the loan's own amount are enough.
  const bare = pickLoanMoves(st.rows, {principal: '50000.00'});
  assert.equal(bare.side, 'borrower'); assert.deepEqual(bare.moves.map((m) => m.kind), ['disbursement', 'interest_payment', 'repayment']);
  // The lender's CSV, with a D/K column and Lithuanian amounts.
  const csv = '\ufeff"Sąskaitos Nr.";"Data";"Gavėjas/Mokėtojas";"Paaiškinimai";"Suma";"Valiuta";"D/K"\n"LT11";"2025.01.14";"UAB Beta";"Paskolos suteikimas pagal sutartį PS-7";"50000,00";"EUR";"D"\n"LT11";"10.02.2025";"UAB Beta";"Palūkanos už sausį";"333,33";"EUR";"K"\n"LT11";"2025-03-01";"Kitas";"Nuoma";"100,00";"EUR";"D"\n';
  const c = readStatementText(csv), pc = pickLoanMoves(c.rows, terms);
  assert.equal(c.format, 'CSV'); assert.equal(pc.side, 'lender');
  assert.deepEqual(pc.moves.map((m) => [m.date, m.amount, m.kind]), [['2025-01-14', '50000.00', 'disbursement'], ['2025-02-10', '333.33', 'interest_payment']]);
  // A table with separate debit and credit columns (an XLSX export).
  const t = fromTable([['Išrašas'], ['Data', 'Mokėtojas', 'Paskirtis', 'Debetas', 'Kreditas'], ['2025-01-14', 'UAB Alfa', 'Paskola', '', '50 000,00'], ['2025-02-10', 'UAB Alfa', 'Paskolos grąžinimas', '1 000,00', '']], 'XLSX');
  assert.deepEqual(t.rows.map((r) => [r.date, r.amount, r.incoming]), [['2025-01-14', '50000.00', true], ['2025-02-10', '1000.00', false]]);
  // The text of a PDF statement: signed amounts before a balance column.
  const pdf = readStatementText('Sąskaitos išrašas\n2025-01-14 ALFA UAB Paskola pagal sutartį PS-7 +50 000,00 50 120,00\n2025-02-10 ALFA UAB Palūkanos už sausį -333,33 49 786,67\n');
  assert.deepEqual(pdf.rows.map((r) => [r.date, r.amount, r.incoming]), [['2025-01-14', '50000.00', true], ['2025-02-10', '333.33', false]]);
  assert.match(pdf.issues[0], /PDF/);
  assert.equal(readStatementText('Laba diena, čia ne išrašas.').rows.length, 0);
  assert.equal(parseDay('31.12.2025'), '2025-12-31'); assert.equal(parseDay('2025-02-30'), null);
});

test('the Excel report follows the day rules', async () => {
  const {interestReportRows} = await import('../src/loans/interest-report.xlsx.mjs');
  const loan = {events: [{event_date: '2025-01-10', kind: 'disbursement', amount: '36500.00'}], annual_rate: '10', basis: 'act365', include_last_day: false, direction: 'received'};
  const days = (l) => interestReportRows(l, {from: '2025-01-10', to: '2025-01-31'}).rows.filter((r) => r.piece).map((r) => [r.piece.from, r.piece.days]);
  assert.deepEqual(days(loan), [['2025-01-10', 22]]);
  assert.deepEqual(days({...loan, include_first_day: false}), [['2025-01-11', 21]]);
  assert.deepEqual(days({...loan, interest_from: '2025-01-21'}), [['2025-01-21', 11]]);
});
