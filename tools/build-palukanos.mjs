// Builds the interest calculator as plain files for a static host (htt.lt/palukanos on IV.lt), from the same list
// of files the program itself serves at /palukanos – so both places always show the same calculator.
//   node tools/build-palukanos.mjs [output dir]     (default: dist/palukanos)
// The page's policy ("nothing may be sent anywhere") is set twice: as a response header in .htaccess, and inside
// the page itself (a <meta> tag), so it holds even where the host ignores .htaccess headers.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {FILES, PALUKANOS_CSP} from '../src/tools/palukanos.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// frame-ancestors is a header-only directive; a <meta> policy must not carry it.
const META_CSP = PALUKANOS_CSP.split(';').map((s) => s.trim()).filter((s) => s && !s.startsWith('frame-ancestors')).join('; ');

export async function buildPalukanos(out = path.join(ROOT, 'dist', 'palukanos'), {programUrl = 'https://apskaita.htt.lt/'} = {}) {
  await fs.rm(out, {recursive: true, force: true});
  const written = [];
  for (const [url, [file]] of Object.entries(FILES)) {
    const rel = url === '/palukanos' ? 'index.html' : url.slice('/palukanos/'.length);
    let body = await fs.readFile(path.join(ROOT, file));
    if (rel === 'index.html') {
      const html = body.toString('utf8');
      if (!html.includes('<meta charset="utf-8">')) throw new Error('palukanos.html: <meta charset> not found');
      body = Buffer.from(html.replace('<meta charset="utf-8">', `<meta charset="utf-8">\n  <meta http-equiv="Content-Security-Policy" content="${META_CSP}">`), 'utf8');
    }
    if (rel === 'app.mjs') {
      // On another domain the link to the accounting program must name its address.
      const js = body.toString('utf8');
      if (!js.includes("h('a', {href: '/'}, 'Apskaita')")) throw new Error('app.mjs: the link to the program not found');
      body = Buffer.from(js.replace("h('a', {href: '/'}, 'Apskaita')", `h('a', {href: '${programUrl}'}, 'Apskaita')`), 'utf8');
    }
    await fs.mkdir(path.dirname(path.join(out, rel)), {recursive: true});
    await fs.writeFile(path.join(out, rel), body);
    written.push(rel);
  }
  await fs.writeFile(path.join(out, '.htaccess'), `# Paskolos palūkanų skaičiuoklė (statiniai failai). Sugeneruota: tools/build-palukanos.mjs – ranka nekeisti.
DirectoryIndex index.html
Options -Indexes
AddType text/javascript .mjs .js
AddDefaultCharset utf-8
<IfModule mod_headers.c>
  Header always set Content-Security-Policy "${PALUKANOS_CSP}"
  Header always set X-Content-Type-Options "nosniff"
  Header always set Referrer-Policy "no-referrer"
  Header always set X-Frame-Options "DENY"
  Header always set Permissions-Policy "geolocation=(), camera=(), microphone=(), payment=(), usb=()"
  Header always set Cross-Origin-Opener-Policy "same-origin"
  Header set Cache-Control "no-cache"
</IfModule>
# Puslapis nieko nepriima: tik failų skaitymas.
<LimitExcept GET HEAD>
  Require all denied
</LimitExcept>
`);
  written.push('.htaccess');
  return {out, files: written.sort()};
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const r = await buildPalukanos(process.argv[2] ? path.resolve(process.argv[2]) : undefined);
  let bytes = 0;
  for (const f of r.files) bytes += (await fs.stat(path.join(r.out, f))).size;
  console.log(`Skaičiuoklė paruošta: ${r.out} (${r.files.length} failų, ${(bytes / 1048576).toFixed(1)} MB)`);
}
