// PDF: metadata, incremental saves, comments, unapplied redactions, attachments, hidden layers.
import { latin1, utf8, utf16be, clip, list, uniq, plural, count, finding as F } from '../util.js';
import { inflate } from '../inflate.js';
import { xmpFindings } from './image.js';

const FIX_PDF = 'Re-export the PDF with metadata removed: `exiftool -all= file.pdf` followed by `qpdf --linearize in.pdf out.pdf` (exiftool alone leaves the old data recoverable), `mat2 file.pdf`, or Acrobat → Redact → Sanitize Document.';

/** Parse a PDF string starting at s[i] ('(' literal or '<' hex). */
export function pdfString(s, i) {
  let raw = '';
  if (s[i] === '(') {
    let depth = 1;
    for (i++; i < s.length && depth > 0; i++) {
      const c = s[i];
      if (c === '\\') {
        const n = s[++i];
        if (n >= '0' && n <= '7') {
          let oct = n;
          while (oct.length < 3 && s[i + 1] >= '0' && s[i + 1] <= '7') oct += s[++i];
          raw += String.fromCharCode(parseInt(oct, 8) & 255);
        } else if (n === '\r' || n === '\n') { if (n === '\r' && s[i + 1] === '\n') i++; }
        else raw += { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }[n] ?? n;
      } else if (c === '(') { depth++; raw += c; }
      else if (c === ')') { if (--depth > 0) raw += c; }
      else raw += c;
      if (raw.length > 4096) break;
    }
  } else if (s[i] === '<' && s[i + 1] !== '<') {
    const end = s.indexOf('>', i);
    const hex = s.slice(i + 1, end < 0 ? i + 1 : end).replace(/[^0-9a-f]/gi, '').slice(0, 8192);
    for (let k = 0; k + 1 < hex.length; k += 2) raw += String.fromCharCode(parseInt(hex.substr(k, 2), 16));
  } else return '';
  const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0) & 255);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return utf16be(bytes.subarray(2));
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return utf8(bytes.subarray(3));
  return raw;
}

/** Raw file text plus the contents of compressed object streams and metadata streams. */
export async function pdfText(b, wantStream = (dict) => /\/ObjStm|\/Metadata|\/XML/.test(dict)) {
  const raw = latin1(b);
  let deep = '';
  let budget = 64 * 1024 * 1024;
  const re = /stream\r?\n/g;
  let m;
  while ((m = re.exec(raw)) && budget > 0) {
    const start = m.index + m[0].length;
    const dict = raw.slice(Math.max(0, m.index - 800), m.index);
    const k = dict.lastIndexOf(' obj');
    const d = k >= 0 ? dict.slice(k) : dict;
    if (!wantStream(d)) continue;
    const end = raw.indexOf('endstream', start);
    if (end < 0) break;
    re.lastIndex = end;
    if (!/\/FlateDecode/.test(d)) { deep += '\n' + raw.slice(start, end); continue; }
    try {
      const data = await inflate(b.subarray(start, end));
      budget -= data.length;
      deep += '\n' + latin1(data);
    } catch { /* encrypted or damaged stream */ }
  }
  return { raw, deep };
}

export async function scanPdf(b) {
  const out = [];
  const { raw, deep } = await pdfText(b);
  const text = raw + deep;
  const encrypted = /\/Encrypt\s+\d+\s+\d+\s+R|\/Encrypt\s*<</.test(raw);

  if (!encrypted) {
    const info = {};
    let empty = 0;
    for (const m of text.matchAll(/\/(Author|Creator|Producer|Title|Subject|Keywords|Company|Manager|CreationDate|ModDate|LastModifiedBy)\s*(?=[(<])/g)) {
      if (m[1] in info) continue;
      const v = pdfString(text, m.index + m[0].length).trim();
      if (v) info[m[1]] = v;
      else if (++empty > 500) break;
    }
    const who = uniq([info.Author, info.LastModifiedBy, info.Company, info.Manager]);
    if (who.length) out.push(F('medium', 'pdf.author', 'Author or organisation in the PDF properties', list(who.map((w) => clip(w, 80))), FIX_PDF));
    const bits = [];
    if (info.Title) bits.push(`title "${clip(info.Title, 80)}"`);
    if (info.Subject) bits.push(`subject "${clip(info.Subject, 60)}"`);
    if (info.Keywords) bits.push(`keywords "${clip(info.Keywords, 60)}"`);
    if (info.Creator) bits.push(`created with ${clip(info.Creator, 60)}`);
    if (info.Producer) bits.push(`produced by ${clip(info.Producer, 60)}`);
    if (info.CreationDate) bits.push(`created ${info.CreationDate.replace(/^D:/, '')}`);
    if (info.ModDate) bits.push(`modified ${info.ModDate.replace(/^D:/, '')}`);
    if (bits.length) {
      const leaky = /[a-z]:\\|\/Users\/|\/home\/|\.docx?\b|\.pptx?\b|\.xlsx?\b/i.test(info.Title || '');
      out.push(F(leaky ? 'medium' : 'low', 'pdf.properties', leaky ? 'The PDF title is the original file name' : 'Title, software and timestamps', bits.join(' · ') + '.', FIX_PDF));
    }
  } else {
    out.push(F('info', 'pdf.encrypted', 'The PDF is encrypted', 'stowaway cannot read the text properties of an encrypted PDF; structural checks below still apply.', ''));
  }

  const x0 = text.indexOf('<x:xmpmeta');
  if (x0 >= 0) {
    const x1 = text.indexOf('</x:xmpmeta>', x0);
    xmpFindings(utf8(Uint8Array.from(text.slice(x0, x1 > 0 ? x1 + 12 : x0 + 65536), (c) => c.charCodeAt(0) & 255)), out, FIX_PDF);
    delete out.motionFlag;
  }

  const eofs = count(raw, /%%EOF/g);
  const linearized = /\/Linearized\b/.test(raw.slice(0, 2048));
  const updates = eofs - (linearized ? 2 : 1);
  if (updates > 0) {
    out.push(F('medium', 'pdf.incremental-saves', 'Earlier versions of this PDF are still inside the file',
      `The file was saved incrementally ${plural(updates, 'time')}. Each save appends changes instead of rewriting, so content that was later deleted, replaced or "redacted" can be recovered.`,
      'Rewrite the file from scratch: `qpdf --linearize in.pdf out.pdf`, "Save As → Optimized/Reduced Size PDF" in Acrobat, or print to a new PDF.'));
  }

  const redact = count(text, /\/Subtype\s*\/Redact\b/g);
  if (redact) {
    out.push(F('high', 'pdf.unapplied-redactions', 'Redaction marks were drawn but never applied',
      `${plural(redact, 'redaction mark')} — the text and images underneath are untouched and can be copied out.`,
      'Acrobat: Redact → Apply, then Sanitize. With other tools, verify by selecting-all and copying the text of the redacted page.'));
  }
  const notes = [...text.matchAll(/\/Subtype\s*\/(Text|FreeText|Highlight|Underline|StrikeOut|Squiggly|Caret|Ink|Stamp|Sound)\b/g)];
  if (notes.length) {
    const authors = [], contents = [];
    for (const m of notes.slice(0, 200)) {
      const win = text.slice(Math.max(0, m.index - 1200), m.index + 1200);
      const t = win.match(/\/T\s*(?=[(<])/);
      if (t && !encrypted) authors.push(pdfString(win, t.index + t[0].length));
      const c = win.match(/\/Contents\s*(?=[(<])/);
      if (c && !encrypted) contents.push(pdfString(win, c.index + c[0].length));
    }
    const sample = uniq(contents.map((c) => c.trim()))[0];
    out.push(F('high', 'pdf.comments', 'Comments and markup annotations',
      `${plural(notes.length, 'annotation')}${uniq(authors).length ? ` by ${list(authors)}` : ''}${sample ? `: "${clip(sample, 140)}"` : ''}.`,
      'Acrobat: Comment pane → select all → delete; or print to a new PDF ("Document" only, not "Document and Markups").'));
  }
  const attach = count(text, /\/Type\s*\/EmbeddedFile\b|\/EmbeddedFiles\b/g);
  if (attach) {
    const namesFound = [];
    for (const m of text.matchAll(/\/Type\s*\/Filespec\b/g)) {
      const win = text.slice(Math.max(0, m.index - 400), m.index + 400);
      const f = win.match(/\/U?F\s*(?=[(<])/);
      if (f) namesFound.push(pdfString(win, f.index + f[0].length));
    }
    out.push(F('medium', 'pdf.attachments', 'Files attached inside the PDF',
      `${uniq(namesFound).length ? list(namesFound.map((n) => clip(n, 60))) : 'Embedded file streams found'}. Attachments are easy to miss: most viewers hide them in a side panel.`,
      'Acrobat: View → Navigation Panels → Attachments → delete.'));
  }
  if (/\/OCProperties\b/.test(text) && /\/OFF\s*\[\s*\d+\s+\d+\s+R/.test(text)) {
    out.push(F('medium', 'pdf.hidden-layers', 'Hidden layers', 'The PDF has layers that are switched off by default. Anyone can turn them on in the Layers panel.', 'Flatten layers on export, or delete the hidden ones in the source document.'));
  }
  if (/\/AcroForm\b/.test(text) && /\/FT\s*\/(Tx|Ch)\b[\s\S]{0,400}?\/V\s*[(<]/.test(text)) {
    out.push(F('low', 'pdf.form-values', 'Filled-in form fields', 'Form field values are stored as editable data. Flatten the form if the values should be final.', 'Print to PDF, or `qpdf --flatten-annotations=all in.pdf out.pdf`.'));
  }
  if (/\/(?:JavaScript|JS)\s*[(<\d]/.test(text)) {
    out.push(F('low', 'pdf.javascript', 'Contains JavaScript', 'Scripts in a PDF can trigger security warnings for the recipient.', 'Acrobat → Sanitize Document, or print to a new PDF.'));
  }
  return out;
}
