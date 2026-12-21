// Reads the text of an agreement in the browser: a PDF with a text layer, or a DOCX. Nothing is sent anywhere – the
// file is opened from the visitor's disk into this page's memory and is gone when the tab is closed.
const MAX_BYTES = 40 * 1024 * 1024;
let pdfjs = null, pdfWorker = null;

/** Loads the PDF reader ahead of time, so that reading works even after the network is switched off. */
export async function warmUp() {
  if (pdfWorker) return;
  pdfjs = await import('/palukanos/vendor/pdf.min.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = '/palukanos/vendor/pdf.worker.min.mjs';
  pdfWorker = new pdfjs.PDFWorker({name: 'palukanos'});
  await pdfWorker.promise;
}

async function pdfText(buffer) {
  await warmUp();
  const task = pdfjs.getDocument({data: new Uint8Array(buffer), worker: pdfWorker, isEvalSupported: false, disableFontFace: true, useSystemFonts: false, useWasm: false, stopAtErrors: false});
  const pages = [];
  try {
    const doc = await task.promise;
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const items = (await page.getTextContent()).items.filter((i) => typeof i.str === 'string');
      // Lines: pieces at (nearly) the same height, left to right; a wide gap inside a line becomes a space.
      const lines = [];
      for (const it of items) {
        const x = it.transform[4], y = it.transform[5], h = Math.abs(it.transform[3]) || 10;
        let line = lines.find((l) => Math.abs(l.y - y) <= Math.max(2, h * 0.35));
        if (!line) { line = {y, parts: []}; lines.push(line); }
        line.parts.push({x, end: x + (it.width || 0), str: it.str, h});
      }
      lines.sort((a, b) => b.y - a.y);
      pages.push(lines.map((l) => {
        l.parts.sort((a, b) => a.x - b.x);
        let out = '', end = null;
        for (const p of l.parts) {
          if (end !== null && p.x - end > p.h * 0.18 && !out.endsWith(' ') && !p.str.startsWith(' ')) out += ' ';
          out += p.str; end = p.end;
        }
        return out.replace(/\s+$/, '');
      }).filter((s) => s.trim()).join('\n'));
      page.cleanup();
    }
    return {text: pages.join('\n\n'), pages: doc.numPages};
  } catch (e) {
    if (e?.name === 'PasswordException') throw new Error('PDF apsaugotas slaptažodžiu – jo perskaityti negalima. Suveskite sąlygas ranka.');
    if (e?.name === 'InvalidPDFException') throw new Error('PDF failas sugadintas arba neatpažintas.');
    throw e;
  } finally { try { await task.destroy(); } catch { /* already gone */ } }
}

const decode = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (m, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, '&');
async function docxText(buffer) {
  const zip = await globalThis.JSZip.loadAsync(buffer);
  const entry = zip.file('word/document.xml');
  if (!entry) throw new Error('Tai ne Word (.docx) dokumentas.');
  const xml = await entry.async('string');
  const paragraphs = [];
  for (const p of xml.split(/<\/w:p>/)) {
    let line = '';
    for (const m of p.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\b[^>]*\/>|<w:br\b[^>]*\/>|<w:cr\b[^>]*\/>|<\/w:tc>/g)) {
      if (m[1] !== undefined) line += decode(m[1]);
      else if (m[0].startsWith('<w:tab')) line += ' ';
      else if (m[0] === '</w:tc>') line += '  ';
      else line += '\n';
    }
    if (line.trim()) paragraphs.push(line.replace(/[ \t]+$/gm, ''));
  }
  return {text: paragraphs.join('\n'), pages: null};
}

/** {text, pages, kind} of a file the visitor chose; throws an Error with a message for them. */
export async function readAgreement(file) {
  if (!file) throw new Error('Failas nepasirinktas.');
  if (file.size > MAX_BYTES) throw new Error('Failas per didelis (iki 40 MB).');
  if (!file.size) throw new Error('Failas tuščias.');
  const buffer = await file.arrayBuffer();
  const head = new Uint8Array(buffer.slice(0, 8));
  const starts = (...b) => b.every((v, i) => head[i] === v);
  let out, kind;
  if (starts(0x25, 0x50, 0x44, 0x46)) { kind = 'PDF'; out = await pdfText(buffer); }
  else if (starts(0x50, 0x4b, 0x03, 0x04)) { kind = 'DOCX'; out = await docxText(buffer); }
  else if (starts(0xd0, 0xcf, 0x11, 0xe0)) throw new Error('Senas Word formatas (.doc) neskaitomas. Išsaugokite dokumentą kaip .docx arba PDF ir įkelkite dar kartą – arba suveskite sąlygas ranka.');
  else if (/\.txt$/i.test(file.name) || file.type === 'text/plain') { kind = 'TXT'; out = {text: new TextDecoder('utf-8').decode(buffer), pages: null}; }
  else if (starts(0xff, 0xd8) || starts(0x89, 0x50, 0x4e, 0x47)) throw new Error('Nuotraukos kol kas neskaitomos. Įkelkite PDF su tekstu arba DOCX – arba suveskite sąlygas ranka.');
  else throw new Error('Šio failo tipo perskaityti nepavyko. Tinka PDF (su tekstu) ir DOCX.');
  const letters = (out.text.match(/[A-Za-zĄČĘĖĮŠŲŪŽąčęėįšųūž]/g) || []).length;
  if (letters < 60) throw new Error(kind === 'PDF' ? 'Šiame PDF teksto nerasta – panašu, kad tai skenuota sutartis (paveikslėlis). Skenuoti dokumentai kol kas neskaitomi: suveskite sąlygas ranka.' : 'Dokumente teksto nerasta. Suveskite sąlygas ranka.');
  return {...out, kind};
}

/**
 * A bank statement the visitor chose: {text} for XML, CSV, MT940 and PDF, or {table} (rows of cells) for XLSX.
 * Read in this page only, like the agreement.
 */
export async function readStatementFile(file) {
  if (!file) throw new Error('Failas nepasirinktas.');
  if (file.size > MAX_BYTES) throw new Error('Failas per didelis (iki 40 MB).');
  if (!file.size) throw new Error('Failas tuščias.');
  const buffer = await file.arrayBuffer();
  const head = new Uint8Array(buffer.slice(0, 8));
  const starts = (...b) => b.every((v, i) => head[i] === v);
  if (starts(0x25, 0x50, 0x44, 0x46)) return {kind: 'PDF', text: (await pdfText(buffer)).text};
  if (starts(0x50, 0x4b, 0x03, 0x04)) {
    if (!globalThis.ExcelJS) throw new Error('Excel skaitytuvas dar neįsikėlė – pabandykite po akimirkos.');
    const wb = new globalThis.ExcelJS.Workbook();
    try { await wb.xlsx.load(buffer); } catch { throw new Error('Šio failo perskaityti nepavyko. Tinka banko išrašas XML, CSV, XLSX arba PDF.'); }
    const table = [];
    wb.worksheets[0]?.eachRow({includeEmpty: false}, (row) => {
      const cells = [];
      for (let c = 1; c <= row.cellCount; c++) {
        const v = row.getCell(c).value;
        if (v instanceof Date) cells.push(v.toISOString().slice(0, 10));
        else if (v && typeof v === 'object' && 'result' in v) cells.push(v.result instanceof Date ? v.result.toISOString().slice(0, 10) : String(v.result ?? ''));
        else if (v && typeof v === 'object' && 'richText' in v) cells.push(v.richText.map((t) => t.text).join(''));
        else cells.push(v === null || v === undefined ? '' : String(v));
      }
      table.push(cells);
    });
    return {kind: 'XLSX', table};
  }
  if (starts(0xd0, 0xcf, 0x11, 0xe0)) throw new Error('Senas Excel formatas (.xls) neskaitomas. Išsaugokite išrašą kaip .xlsx arba CSV.');
  if (starts(0xff, 0xd8) || starts(0x89, 0x50, 0x4e, 0x47)) throw new Error('Nuotraukos neskaitomos. Įkelkite banko išrašą XML, CSV, XLSX arba PDF su tekstu.');
  // Text: UTF-8, or the Baltic code page older bank exports use.
  let text = new TextDecoder('utf-8').decode(buffer);
  if (text.includes('\ufffd')) { try { text = new TextDecoder('windows-1257').decode(buffer); } catch { /* keep UTF-8 */ } }
  return {kind: /^\s*(?:\ufeff)?</.test(text) ? 'XML' : 'tekstas', text};
}
