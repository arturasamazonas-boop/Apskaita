// The public interest calculator at /palukanos: a page for anyone, apart from the accounting program.
//
// Everything happens in the visitor's browser – reading the agreement (PDF text, DOCX), finding its terms, the
// calculation and the Excel file. The page is served with a policy under which the browser itself refuses to send
// anything anywhere (connect-src 'none', form-action 'none'), so "the agreement does not leave your computer" is
// enforced by the browser rather than promised. Nothing is received here: only GET requests for fixed files.
//
// The reading rules, the calculation and the report are the program's own modules (src/loans/…), served as they are.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const JS = 'text/javascript; charset=utf-8';
// Every file the page may load, and nothing else.
export const FILES = {
  '/palukanos': ['public/palukanos.html', 'text/html; charset=utf-8'],
  '/palukanos/app.css': ['public/css/palukanos.css', 'text/css; charset=utf-8'],
  '/palukanos/app.mjs': ['public/js/palukanos/app.mjs', JS],
  '/palukanos/read.mjs': ['public/js/palukanos/read.mjs', JS],
  '/palukanos/date-field.mjs': ['public/js/date-field.mjs', JS],
  '/palukanos/lib/loans/interest.mjs': ['src/loans/interest.mjs', JS],
  '/palukanos/lib/loans/contract-parser.mjs': ['src/loans/contract-parser.mjs', JS],
  '/palukanos/lib/loans/statement.mjs': ['src/loans/statement.mjs', JS],
  '/palukanos/lib/loans/interest-report.xlsx.mjs': ['src/loans/interest-report.xlsx.mjs', JS],
  '/palukanos/lib/lib/money.mjs': ['src/lib/money.mjs', JS],
  '/palukanos/lib/lib/errors.mjs': ['src/lib/errors.mjs', JS],
  '/palukanos/vendor/exceljs.min.js': ['node_modules/exceljs/dist/exceljs.min.js', JS],
  '/palukanos/vendor/jszip.min.js': ['node_modules/jszip/dist/jszip.min.js', JS],
  '/palukanos/vendor/pdf.min.mjs': ['node_modules/pdfjs-dist/legacy/build/pdf.min.mjs', JS],
  '/palukanos/vendor/pdf.worker.min.mjs': ['node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs', JS],
};

// No connection may be opened from the page (fetch, XHR, WebSocket, beacons), no form may be submitted, nothing may
// be loaded from another site, and the page cannot be framed.
export const PALUKANOS_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; worker-src 'self'; child-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";
const HEADERS = {
  'Content-Security-Policy': PALUKANOS_CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'geolocation=(), camera=(), microphone=(), payment=(), usb=()', 'Cross-Origin-Opener-Policy': 'same-origin',
};

const cache = new Map(); // path → {body, etag}
async function load(file) {
  let hit = cache.get(file);
  if (!hit || process.env.NODE_ENV !== 'production') {
    const body = await fs.readFile(path.join(ROOT, file));
    hit = {body, etag: `"${crypto.createHash('sha256').update(body).digest('hex').slice(0, 20)}"`};
    cache.set(file, hit);
  }
  return hit;
}

/** Serves the calculator; true when the request was for it. */
export async function handlePalukanos(req, res) {
  const raw = String(req.url || '').split('?')[0];
  if (raw !== '/palukanos' && !raw.startsWith('/palukanos/')) return false;
  const p = raw === '/palukanos/' ? '/palukanos' : raw;
  const send = (status, headers, body) => { res.writeHead(status, {...HEADERS, ...headers}); res.end(body); };
  const entry = Object.hasOwn(FILES, p) ? FILES[p] : null;
  if (!entry) { send(404, {'Content-Type': 'text/plain; charset=utf-8'}, 'Nerasta'); return true; }
  if (req.method !== 'GET' && req.method !== 'HEAD') { send(405, {Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8'}, 'Šis puslapis nieko nepriima.'); return true; }
  try {
    const {body, etag} = await load(entry[0]);
    const headers = {'Content-Type': entry[1], ETag: etag, 'Cache-Control': 'no-cache', 'Content-Length': body.length};
    if (req.headers['if-none-match'] === etag) send(304, {ETag: etag, 'Cache-Control': 'no-cache'});
    else send(200, headers, req.method === 'HEAD' ? undefined : body);
  } catch (e) {
    console.error(`[palukanos] ${p}: ${e.message}`);
    send(500, {'Content-Type': 'text/plain; charset=utf-8'}, 'Klaida');
  }
  return true;
}
