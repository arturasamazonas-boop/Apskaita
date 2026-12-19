// The calculator as plain files for a static host (htt.lt/palukanos): the same files the program serves, the same
// "nothing may be sent" policy – as a header in .htaccess and inside the page itself.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {buildPalukanos} from '../tools/build-palukanos.mjs';
import {FILES, PALUKANOS_CSP} from '../src/tools/palukanos.mjs';

test('the static copy has every file of the calculator and carries its policy twice', async () => {
  const out = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'palukanos-static-')), 'palukanos');
  const r = await buildPalukanos(out);
  assert.equal(r.files.length, Object.keys(FILES).length + 1);
  for (const url of Object.keys(FILES)) await fs.access(path.join(out, url === '/palukanos' ? 'index.html' : url.slice('/palukanos/'.length)));
  const html = await fs.readFile(path.join(out, 'index.html'), 'utf8');
  const meta = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html)?.[1] || '';
  for (const rule of ["default-src 'none'", "connect-src 'none'", "form-action 'none'", "script-src 'self'"]) assert.ok(meta.includes(rule), rule);
  assert.ok(!meta.includes('frame-ancestors'), 'a header-only directive is not put into <meta>');
  // Every reference in the page is under /palukanos/, so the copy works at htt.lt/palukanos as it is.
  for (const m of html.matchAll(/(?:src|href)="([^"]+)"/g)) assert.ok(m[1].startsWith('/palukanos/') || m[1].startsWith('data:'), m[1]);
  const ht = await fs.readFile(path.join(out, '.htaccess'), 'utf8');
  assert.ok(ht.includes(`Header always set Content-Security-Policy "${PALUKANOS_CSP}"`));
  assert.match(ht, /AddType text\/javascript \.mjs/); assert.match(ht, /<LimitExcept GET HEAD>/);
  // On another domain the link back to the program names its address; the program's own copy is not changed.
  assert.match(await fs.readFile(path.join(out, 'app.mjs'), 'utf8'), /href: 'https:\/\/apskaita\.htt\.lt\/'/);
  assert.match(await fs.readFile(new URL('../public/js/palukanos/app.mjs', import.meta.url), 'utf8'), /h\('a', \{href: '\/'\}, 'Apskaita'\)/);
  await fs.rm(path.dirname(out), {recursive: true, force: true});
});
