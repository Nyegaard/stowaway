// Shared helpers. Everything in src/ except cli.js runs unchanged in Node and in browsers.

export const SEVERITIES = ['info', 'low', 'medium', 'high'];
export const sevRank = (s) => SEVERITIES.indexOf(s);

const td8 = new TextDecoder('utf-8', { fatal: false });
export const utf8 = (b) => td8.decode(b);
export const utf16le = (b) => new TextDecoder('utf-16le').decode(b);
export const utf16be = (b) => new TextDecoder('utf-16be').decode(b);

/** Bytes -> string, one char per byte. Lets us run regexes over binary data. */
export function latin1(b, start = 0, end = b.length) {
  let s = '';
  const CH = 0x8000;
  for (let i = start; i < end; i += CH) {
    s += String.fromCharCode.apply(null, b.subarray(i, Math.min(end, i + CH)));
  }
  return s;
}

export const u16 = (b, o, le = true) => (le ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1]);
export const u32 = (b, o, le = true) =>
  (le
    ? b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)
    : (b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;

export function startsWith(b, sig, at = 0) {
  if (b.length < at + sig.length) return false;
  for (let i = 0; i < sig.length; i++) {
    const c = typeof sig === 'string' ? sig.charCodeAt(i) : sig[i];
    if (b[at + i] !== c) return false;
  }
  return true;
}

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
export function xmlDecode(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(cp); } catch { return m; }
    }
    return ENT[e] ?? m;
  });
}

// ---- one pass over text that may have been made to be slow ----------------------------------
// /<a>[\s\S]*?<\/a>/g looks harmless, but on a file of nothing but "<a>" it reads to the end of the
// file once for every one of them.

/** Every stretch from `open` (a string or a /g regex) to the next `close`, each character read once. */
export function* pairs(s, open, close) {
  let i = 0;
  for (;;) {
    let at, len;
    if (typeof open === 'string') { at = s.indexOf(open, i); len = open.length; }
    else { open.lastIndex = i; const m = open.exec(s); at = m ? m.index : -1; len = m ? m[0].length : 0; }
    if (at < 0) return;
    const e = s.indexOf(close, at + len);
    if (e < 0) return; // nothing closes this one, so nothing closes the ones after it
    i = e + close.length;
    yield { index: at, end: i, open: s.slice(at, at + len), inner: s.slice(at + len, e), all: s.slice(at, i) };
  }
}
export function cutPairs(s, open, close, put = '') {
  let out = '', i = 0;
  for (const p of pairs(s, open, close)) { out += s.slice(i, p.index) + put; i = p.end; }
  return out + s.slice(i);
}
/** Without the zeros that fill up a fixed-size field. */
export function trimZeros(s) {
  let e = s.length;
  while (e > 0 && s[e - 1] === '\0') e--;
  return s.slice(0, e);
}
export const stripTags = (xml) => xmlDecode(xml.replace(/<[^<>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

/** Attribute value from a single tag's source text. */
export function attr(tag, name) {
  const m = tag.match(new RegExp(`(?:^|[\\s<])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=\\s*"([^"]*)"`));
  return m ? xmlDecode(m[1]) : null;
}
/** A start tag. An attribute may hold a ">", so quotes count; nothing in a tag may hold a "<". */
export const tagRe = (name, having = '') => new RegExp(`<${name}\\b${having && `(?=[^<]*\\s${having}=")`}[^<>"]*(?:"[^<"]*"[^<>"]*)*>`, 'g');
/** Text content of the first <tag>...</tag>. */
export function tagText(xml, tag) {
  const m = pairs(xml, new RegExp(`<${tag}(?:\\s[^<>]*)?>`, 'g'), `</${tag}>`).next().value;
  return m ? stripTags(m.inner) : '';
}
export const count = (s, re) => (s.match(re) || []).length;
export const all = (s, re, g = 1) => [...s.matchAll(re)].map((m) => m[g]);

export function clip(s, n = 140) {
  s = String(s).replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}
export const uniq = (a) => [...new Set(a.filter((x) => x !== null && x !== undefined && x !== ''))];
export function list(a, n = 5) {
  const u = uniq(a);
  return u.slice(0, n).join(', ') + (u.length > n ? ` (+${u.length - n} more)` : '');
}
export const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;

/** Never echo a whole secret back: the report itself gets pasted into chats and logs. */
export function mask(secret) {
  const s = String(secret);
  if (s.length <= 10) return s.slice(0, 2) + '…';
  return `${s.slice(0, 6)}…${s.slice(-2)} (${s.length} chars)`;
}

export function isProbablyText(b) {
  const n = Math.min(b.length, 8192);
  if (n === 0) return true;
  if (startsWith(b, [0xff, 0xfe]) || startsWith(b, [0xfe, 0xff])) return true; // UTF-16 BOM
  let ctl = 0;
  for (let i = 0; i < n; i++) {
    const c = b[i];
    if (c === 0) return false;
    if (c < 9 || (c > 13 && c < 32 && c !== 27)) ctl++;
  }
  return ctl / n < 0.05;
}
export function decodeText(b) {
  if (startsWith(b, [0xff, 0xfe])) return utf16le(b.subarray(2));
  if (startsWith(b, [0xfe, 0xff])) return utf16be(b.subarray(2));
  return utf8(b);
}

export function humanSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Build a finding. `fix` says how to get rid of it; stowaway itself never modifies files. */
export function finding(severity, code, title, detail, fix, where) {
  const f = { severity, code, title, detail: detail || '' };
  if (fix) f.fix = fix;
  if (where) f.where = where;
  return f;
}
