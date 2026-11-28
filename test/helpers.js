// Builders for small synthetic fixtures, so the test suite ships no binary files.
import { deflateRawSync, deflateSync } from 'node:zlib';

const enc = new TextEncoder();
export const bytes = (x) => (typeof x === 'string' ? enc.encode(x) : x);
export const cat = (...parts) => {
  const arrs = parts.map((p) => (typeof p === 'string' ? Uint8Array.from(p, (c) => c.charCodeAt(0) & 255) : p instanceof Uint8Array ? p : Uint8Array.from(p)));
  const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0));
  let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
};
const le16 = (n) => [n & 255, (n >> 8) & 255];
const le32 = (n) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255];
const be32 = (n) => [(n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255];

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
const crc32 = (b) => { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

/** files: { 'path/in/zip': string | Uint8Array } */
export function zip(files, { store = false } = {}) {
  const local = [], central = [];
  let off = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = bytes(content);
    const nameB = enc.encode(name);
    const comp = store ? data : new Uint8Array(deflateRawSync(data));
    const method = store ? 0 : 8;
    const crc = crc32(data);
    const head = cat([0x50, 0x4b, 3, 4], le16(20), le16(0x800), le16(method), le16(0), le16(0), le32(crc), le32(comp.length), le32(data.length), le16(nameB.length), le16(0), nameB);
    local.push(head, comp);
    central.push(cat([0x50, 0x4b, 1, 2], le16(20), le16(20), le16(0x800), le16(method), le16(0), le16(0), le32(crc), le32(comp.length), le32(data.length), le16(nameB.length), le16(0), le16(0), le16(0), le16(0), le32(0), le32(off), nameB));
    off += head.length + comp.length;
  }
  const cd = cat(...central);
  const n = Object.keys(files).length;
  return cat(...local, cd, [0x50, 0x4b, 5, 6], le16(0), le16(0), le16(n), le16(n), le32(cd.length), le32(off), le16(0));
}

/** Little-endian TIFF with IFD0 (+ optional GPS IFD). Entries: [tag, type, value]. */
export function tiff({ ifd0 = [], gps = null }) {
  const ifds = [ifd0.slice()];
  if (gps) { ifds[0].push([0x8825, 4, 'GPSPTR']); ifds.push(gps); }
  const sizes = ifds.map((e) => 2 + e.length * 12 + 4);
  const offs = [8];
  for (let i = 1; i < ifds.length; i++) offs.push(offs[i - 1] + sizes[i - 1]);
  let dataOff = offs[offs.length - 1] + sizes[sizes.length - 1];
  const data = [];
  const out = [0x49, 0x49, 42, 0, ...le32(8)];
  ifds.forEach((entries, idx) => {
    entries.sort((a, b) => a[0] - b[0]);
    out.push(...le16(entries.length));
    for (const [tag, type, v] of entries) {
      let payload, cnt;
      if (v === 'GPSPTR') { payload = le32(offs[1]); cnt = 1; }
      else if (type === 2) { payload = [...enc.encode(v), 0]; cnt = payload.length; }
      else if (type === 5) { payload = v.flatMap(([n, d]) => [...le32(n), ...le32(d)]); cnt = v.length; }
      else if (type === 4) { payload = v.flatMap((n) => le32(n)); cnt = v.length; }
      else { payload = [...v]; cnt = v.length; }
      out.push(...le16(tag), ...le16(type), ...le32(cnt));
      if (payload.length <= 4) out.push(...payload, ...new Array(4 - payload.length).fill(0));
      else { out.push(...le32(dataOff)); data.push(...payload); dataOff += payload.length; }
    }
    out.push(...le32(0));
  });
  return Uint8Array.from([...out, ...data]);
}

export function jpeg({ exif = null, trailing = null } = {}) {
  const parts = [[0xff, 0xd8]];
  if (exif) {
    const body = cat('Exif\0\0', exif);
    parts.push([0xff, 0xe1, ((body.length + 2) >> 8) & 255, (body.length + 2) & 255], body);
  }
  parts.push([0xff, 0xda, 0, 2, 1, 2, 3, 0xff, 0x00, 4, 0xff, 0xd9]);
  if (trailing) parts.push(trailing);
  return cat(...parts);
}

export const gpsJpeg = (extra = {}) => jpeg({
  exif: tiff({
    ifd0: [[0x010f, 2, 'ACME'], [0x0110, 2, 'Phone 9']],
    gps: [[1, 2, 'N'], [2, 5, [[55, 1], [40, 1], [3396, 100]]], [3, 2, 'E'], [4, 5, [[12, 1], [34, 1], [588, 100]]]],
  }),
  ...extra,
});

export function png({ text = {}, trailing = null } = {}) {
  const chunk = (type, data) => cat(be32(data.length), type, data, be32(crc32(cat(type, data))));
  const parts = [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], chunk('IHDR', Uint8Array.from([...be32(1), ...be32(1), 8, 0, 0, 0, 0]))];
  for (const [k, v] of Object.entries(text)) parts.push(chunk('tEXt', cat(k, [0], v)));
  parts.push(chunk('IDAT', new Uint8Array(deflateSync(Uint8Array.from([0, 0])))), chunk('IEND', new Uint8Array(0)));
  if (trailing) parts.push(trailing);
  return cat(...parts);
}

export const pdf = (body, { saves = 1 } = {}) =>
  bytes(`%PDF-1.4\n${body}\n` + 'xref\n0 1\ntrailer << /Root 1 0 R >>\nstartxref\n0\n%%EOF\n'.repeat(saves));

export const CT = '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>';
