// Photos and video: EXIF/GPS, XMP, IPTC, embedded thumbnails, data after the end of the image.
import { u16, u32, latin1, utf8, utf16le, startsWith, clip, list, uniq, plural, count, all, xmlDecode, humanSize, finding as F } from '../util.js';
import { inflate } from '../inflate.js';

const FIX_META = 'Strip metadata before sharing: `exiftool -all= file` or `mat2 file`; on Windows: Properties → Details → "Remove Properties and Personal Information"; on a phone, share with location turned off.';

// ---- TIFF / EXIF ---------------------------------------------------------------------
const TYPE_SIZE = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8];

export function parseTiff(b, base) {
  if (base + 8 > b.length) return null;
  const le = b[base] === 0x49 && b[base + 1] === 0x49;
  if (!le && !(b[base] === 0x4d && b[base + 1] === 0x4d)) return null;
  const U16 = (o) => u16(b, base + o, le);
  const U32 = (o) => u32(b, base + o, le);
  if (U16(2) !== 42) return null;

  const readIfd = (off) => {
    const tags = new Map();
    if (!off || base + off + 2 > b.length) return { tags, next: 0 };
    const n = U16(off);
    if (n > 512) return { tags, next: 0 };
    for (let i = 0; i < n; i++) {
      const e = off + 2 + i * 12;
      if (base + e + 12 > b.length) break;
      const type = U16(e + 2), cnt = U32(e + 4);
      const total = (TYPE_SIZE[type] || 1) * cnt;
      const vo = total <= 4 ? e + 8 : U32(e + 8);
      if (total > 1 << 20 || base + vo + total > b.length) continue;
      tags.set(U16(e), { type, cnt, vo });
    }
    const nextAt = off + 2 + n * 12;
    return { tags, next: base + nextAt + 4 <= b.length ? U32(nextAt) : 0 };
  };
  const value = (t) => {
    if (!t) return undefined;
    const { type, cnt, vo } = t;
    const o = base + vo;
    if (type === 2) return latin1(b, o, o + cnt).replace(/\0+$/, '').trim();
    if (type === 1 || type === 7) return b.subarray(o, o + cnt);
    const out = [];
    for (let i = 0; i < cnt; i++) {
      if (type === 3) out.push(U16(vo + i * 2));
      else if (type === 4) out.push(U32(vo + i * 4));
      else if (type === 9) out.push(U32(vo + i * 4) | 0);
      else if (type === 5 || type === 10) {
        const den = U32(vo + i * 8 + 4);
        out.push(den ? U32(vo + i * 8) / den : 0);
      }
    }
    return out;
  };
  const ifd0 = readIfd(U32(4));
  const ptr = (tags, tag) => { const v = value(tags.get(tag)); return Array.isArray(v) ? v[0] : 0; };
  const exif = readIfd(ptr(ifd0.tags, 0x8769));
  const gps = readIfd(ptr(ifd0.tags, 0x8825));
  const ifd1 = readIfd(ifd0.next);
  return { get: (ifd, tag) => value({ ifd0, exif, gps, ifd1 }[ifd].tags.get(tag)) };
}

function exifFindings(t, out) {
  if (!t) return;
  const g = (ifd, tag) => t.get(ifd, tag);
  // GPS
  const lat = g('gps', 2), lon = g('gps', 4);
  if (Array.isArray(lat) && Array.isArray(lon) && lat.length === 3 && lon.length === 3) {
    const dec = (v, ref) => (v[0] + v[1] / 60 + v[2] / 3600) * (/^[SW]/i.test(ref || '') ? -1 : 1);
    const la = dec(lat, g('gps', 1)), lo = dec(lon, g('gps', 3));
    if (Number.isFinite(la) && Number.isFinite(lo) && !(la === 0 && lo === 0)) {
      const alt = g('gps', 6);
      const date = g('gps', 29);
      out.push(F('high', 'image.gps', 'GPS location where the photo was taken',
        `${la.toFixed(5)}, ${lo.toFixed(5)}${Array.isArray(alt) && alt[0] ? ` · altitude ${Math.round(alt[0])} m` : ''}${date ? ` · ${date}` : ''}. ` +
        'That is accurate to a few metres — enough to find a home address.', FIX_META));
    }
  }
  const owner = uniq([g('exif', 0xa430), g('ifd0', 0x013b), xp(g('ifd0', 0x9c9d))].map(str));
  if (owner.length) out.push(F('medium', 'image.owner', 'Name of the photographer or camera owner', list(owner), FIX_META));
  const serial = uniq([g('exif', 0xa431), g('exif', 0xa435)].map(str));
  if (serial.length) {
    out.push(F('medium', 'image.serial', 'Camera or lens serial number',
      `${list(serial)} — the same serial appears in every photo from this device, so separate photos can be linked to one owner.`, FIX_META));
  }
  const bits = [];
  const make = str(g('ifd0', 0x010f)), model = str(g('ifd0', 0x0110));
  if (make || model) bits.push(`taken with ${[make, model].filter(Boolean).join(' ')}`);
  const when = str(g('exif', 0x9003)) || str(g('ifd0', 0x0132));
  if (when) bits.push(`on ${when}`);
  const sw = str(g('ifd0', 0x0131));
  if (sw) bits.push(`software ${clip(sw, 50)}`);
  const desc = uniq([str(g('ifd0', 0x010e)), xp(g('ifd0', 0x9c9b)), xp(g('ifd0', 0x9c9c)), str(g('ifd0', 0x8298))]);
  if (desc.length) bits.push(`description/copyright: "${clip(desc.join(' / '), 80)}"`);
  if (bits.length) out.push(F('low', 'image.camera', 'Camera, date and software details', bits.join(' · ') + '.', FIX_META));
  const thumbLen = g('ifd1', 0x0202);
  if (g('ifd1', 0x0201) && Array.isArray(thumbLen) && thumbLen[0] > 0) {
    out.push(F('medium', 'image.thumbnail', 'Embedded thumbnail of the original picture',
      `A ${humanSize(thumbLen[0])} preview is stored inside the file. Some editors do not update it, so it can still show the picture before you cropped or blurred it.`, FIX_META));
  }
}
const str = (v) => (typeof v === 'string' ? v.replace(/[^\x20-\x7e\u00a0-\uffff]/g, '').trim() : '');
const xp = (v) => (v instanceof Uint8Array ? utf16le(v).replace(/\0+$/, '').trim() : '');

// ---- XMP (shared with PDF) -------------------------------------------------------------
export function xmpFindings(xmp, out, fix = FIX_META) {
  if (!xmp) return;
  const get = (name) => {
    const a = xmp.match(new RegExp(`\\b${name}="([^"]*)"`));
    if (a) return xmlDecode(a[1]).trim();
    const e = xmp.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`));
    return e ? xmlDecode(e[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim() : '';
  };
  const faces = uniq(all(xmp, /\b(?:mwg-rs:Name|MPReg:PersonDisplayName|apple-fi:Name)="([^"]+)"/g)
    .concat(all(xmp, /<(?:mwg-rs:Name|MPReg:PersonDisplayName)>([^<]+)</g)).map(xmlDecode));
  if (faces.length) {
    out.push(F('high', 'image.face-tags', 'People tagged by name in the picture',
      `${list(faces)} — names attached to face regions by a photo app.`, fix));
  }
  const creator = get('dc:creator') || get('photoshop:Credit') || get('xmpRights:Owner');
  if (creator) out.push(F('medium', 'xmp.creator', 'Creator name in XMP metadata', clip(creator, 100), fix));
  const place = uniq(['Iptc4xmpCore:Location', 'photoshop:City', 'photoshop:State', 'photoshop:Country', 'exif:GPSLatitude', 'exif:GPSLongitude'].map(get));
  if (place.length) out.push(F(get('exif:GPSLatitude') ? 'high' : 'medium', 'xmp.location', 'Location recorded in XMP metadata', list(place, 6), fix));
  const history = count(xmp, /\bstEvt:action\b/g);
  const tool = get('xmp:CreatorTool');
  const bits = [];
  if (tool) bits.push(`created with ${clip(tool, 60)}`);
  if (history) bits.push(`${plural(history, 'edit-history entry', 'edit-history entries')}`);
  if (/\bxmpMM:(?:DocumentID|OriginalDocumentID)\b/.test(xmp)) bits.push('document IDs that link this file to its source file and to other exports of it');
  const derived = get('stRef:filePath') || get('photoshop:DocumentAncestors');
  if (derived) bits.push(`source file "${clip(derived, 80)}"`);
  if (bits.length) out.push(F('low', 'xmp.history', 'Editing software and history in XMP metadata', bits.join(' · ') + '.', fix));
  if (/\b(?:GCamera:MotionPhoto|GCamera:MicroVideo)="1"/.test(xmp)) out.motionFlag = true;
}

// ---- IPTC (legacy press metadata in JPEG APP13) ----------------------------------------
const IPTC = { 5: 'title', 25: 'keyword', 80: 'by-line', 90: 'city', 92: 'sub-location', 95: 'state', 101: 'country', 105: 'headline', 110: 'credit', 115: 'source', 116: 'copyright', 120: 'caption', 122: 'writer' };
function iptcFindings(seg, out) {
  const bits = [];
  for (let i = 0; i + 5 <= seg.length; i++) {
    if (seg[i] !== 0x1c || seg[i + 1] !== 2) continue;
    const ds = seg[i + 2], len = u16(seg, i + 3, false);
    if (len > 4096 || i + 5 + len > seg.length) continue;
    if (IPTC[ds] && len) bits.push(`${IPTC[ds]}: "${clip(utf8(seg.subarray(i + 5, i + 5 + len)), 60)}"`);
    i += 4 + len;
  }
  if (bits.length) out.push(F('medium', 'image.iptc', 'IPTC caption and credit fields', list(bits, 5) + '.', FIX_META));
}

function trailing(b, end, out, kind) {
  const extra = b.length - end;
  if (extra < 16) return;
  const tail = b.subarray(end);
  const head = latin1(tail, 0, Math.min(tail.length, 4096));
  if (head.includes('ftyp') || out.motionFlag) {
    out.push(F('high', 'image.motion-photo', 'A video clip is hidden inside this "still" photo',
      `${humanSize(extra)} of video follows the image (Motion Photo / Live Photo). It usually covers the seconds before and after the shot, with sound.`,
      'Export as a still: in Google Photos/Samsung Gallery use "Export → Still photo"; or `exiftool -trailer:all= file`.'));
  } else if (startsWith(tail, [0xff, 0xd8, 0xff]) || head.includes('MPF\0')) {
    out.push(F('low', 'image.extra-images', 'Additional images stored after the main picture',
      `${humanSize(extra)} of extra image data (typically an HDR gain map, depth map or preview). Occasionally this is an unedited original.`, FIX_META));
  } else {
    out.push(F('high', 'image.trailing-data', `Data after the end of the ${kind} image`,
      `${humanSize(extra)} follow the point where the image officially ends. This is what the "aCropalypse" bug looked like: a cropped or redacted screenshot that still contained the rest of the original. It can also be data deliberately appended to the file.`,
      'Re-export the image from an editor (do not just re-save in the same tool), or `exiftool -trailer:all= file`.'));
  }
}

// ---- format walkers --------------------------------------------------------------------
export async function scanJpeg(b) {
  const out = [];
  let o = 2, xmp = '', end = -1;
  while (o + 4 <= b.length) {
    if (b[o] !== 0xff) break;
    const m = b[o + 1];
    if (m === 0xff) { o++; continue; }
    if (m === 0xd9) { end = o + 2; break; }
    if ((m >= 0xd0 && m <= 0xd8) || m === 0x01) { o += 2; continue; }
    const len = u16(b, o + 2, false);
    if (m === 0xda) {
      o += 2 + len;
      for (;;) {
        o = b.indexOf(0xff, o);
        if (o < 0 || o + 1 >= b.length) { o = b.length; break; }
        const n = b[o + 1];
        if (n === 0 || (n >= 0xd0 && n <= 0xd7)) { o += 2; continue; }
        if (n === 0xff) { o++; continue; }
        break;
      }
      continue;
    }
    const seg = b.subarray(o + 4, o + 2 + len);
    if (m === 0xe1 && startsWith(seg, 'Exif\0\0')) exifFindings(parseTiff(b, o + 10), out);
    else if (m === 0xe1 && startsWith(seg, 'http://ns.adobe.com/xap/1.0/\0')) xmp += utf8(seg.subarray(29));
    else if (m === 0xed) iptcFindings(seg, out);
    else if (m === 0xfe && seg.length > 2) {
      const c = latin1(seg).trim();
      if (c && !/^(CREATOR: gd-jpeg|Lavc|File source)/i.test(c)) out.push(F('low', 'image.comment', 'Comment embedded in the image', `"${clip(c, 120)}"`, FIX_META));
    }
    o += 2 + len;
  }
  xmpFindings(xmp, out);
  if (end > 0) trailing(b, end, out, 'JPEG');
  delete out.motionFlag;
  return out;
}

export async function scanPng(b) {
  const out = [];
  let o = 8, end = -1;
  const textBits = [];
  let xmp = '';
  while (o + 12 <= b.length) {
    const len = u32(b, o, false);
    const type = latin1(b, o + 4, o + 8);
    const data = b.subarray(o + 8, o + 8 + len);
    o += 12 + len;
    if (type === 'IEND') { end = o; break; }
    if (type === 'eXIf') exifFindings(parseTiff(data, 0), out);
    if (type !== 'tEXt' && type !== 'zTXt' && type !== 'iTXt') continue;
    const z = data.indexOf(0);
    if (z < 0) continue;
    const key = latin1(data, 0, z);
    let val = '';
    try {
      if (type === 'tEXt') val = latin1(data, z + 1);
      else if (type === 'zTXt') val = latin1(await inflate(data.subarray(z + 2)));
      else {
        const compressed = data[z + 1] === 1;
        let p = z + 3;
        p = data.indexOf(0, p) + 1; // language tag
        p = data.indexOf(0, p) + 1; // translated keyword
        val = utf8(compressed ? await inflate(data.subarray(p)) : data.subarray(p));
      }
    } catch { continue; }
    if (/^XML:com\.adobe\.xmp$/i.test(key)) xmp += val;
    else if (/^(parameters|prompt|workflow|Dream|sd-metadata|invokeai_metadata|generation_data)$/i.test(key)) {
      out.push(F('medium', 'image.ai-parameters', 'AI image-generation settings and prompt',
        `The "${key}" field holds the full generation recipe: "${clip(val, 140)}".`, FIX_META));
    } else if (val.trim()) textBits.push(`${key}: "${clip(val, 60)}"`);
  }
  if (textBits.length) out.push(F('low', 'image.text-chunks', 'Text fields embedded in the PNG', list(textBits, 5) + '.', FIX_META));
  xmpFindings(xmp, out);
  if (end > 0) trailing(b, end, out, 'PNG');
  delete out.motionFlag;
  return out;
}

export async function scanWebp(b) {
  const out = [];
  let o = 12;
  while (o + 8 <= b.length) {
    const id = latin1(b, o, o + 4), len = u32(b, o + 4);
    const data = b.subarray(o + 8, o + 8 + len);
    if (id === 'EXIF') exifFindings(parseTiff(data, startsWith(data, 'Exif\0\0') ? 6 : 0), out);
    if (id === 'XMP ') xmpFindings(utf8(data), out);
    o += 8 + len + (len & 1);
  }
  delete out.motionFlag;
  return out;
}

export async function scanTiff(b) {
  const out = [];
  exifFindings(parseTiff(b, 0), out);
  return out;
}

/** HEIC/AVIF: locate the Exif payload by signature rather than walking the item tables. */
export async function scanHeif(b) {
  const out = [];
  const s = latin1(b, 0, Math.min(b.length, 4 * 1024 * 1024));
  const m = s.match(/Exif\0\0(?=II\*\0|MM\0\*)/);
  if (m) exifFindings(parseTiff(b, m.index + 6), out);
  const x = s.indexOf('<x:xmpmeta');
  if (x >= 0) xmpFindings(s.slice(x, s.indexOf('</x:xmpmeta>', x) + 12), out);
  delete out.motionFlag;
  return out;
}

export async function scanVideo(b) {
  const out = [];
  const N = 8 * 1024 * 1024;
  const s = b.length <= 2 * N ? latin1(b) : latin1(b, 0, N) + latin1(b, b.length - N);
  const loc = s.match(/([+-]\d{2}\.\d{3,})([+-]\d{3}\.\d{3,})(?:[+-]\d+(?:\.\d+)?)?\//);
  if (loc) {
    out.push(F('high', 'video.gps', 'GPS location where the video was recorded',
      `${parseFloat(loc[1]).toFixed(5)}, ${parseFloat(loc[2]).toFixed(5)} — accurate to a few metres.`,
      'Re-export without location: `exiftool -all= file` or `ffmpeg -i in.mp4 -map_metadata -1 -c copy out.mp4`.'));
  }
  const bits = [];
  for (const [re, label] of [[/com\.apple\.quicktime\.model/, 'device model'], [/com\.apple\.quicktime\.creationdate/, 'recording date'], [/com\.android\.(?:version|manufacturer)/, 'Android device details'], [/©too/, 'encoder']]) {
    if (re.test(s)) bits.push(label);
  }
  if (bits.length) out.push(F('low', 'video.device', 'Device and recording details', list(bits, 6) + '.', '`ffmpeg -i in.mp4 -map_metadata -1 -c copy out.mp4`'));
  return out;
}

export function scanSvg(text, ctx) {
  const out = [];
  const paths = uniq(all(text, /\b(?:inkscape:export-filename|sodipodi:docname|sodipodi:absref|inkscape:export-xdpi-path)="([^"]*)"/g)
    .concat(all(text, /\b(?:xlink:)?href="(file:[^"]*|[a-zA-Z]:[\\/][^"]*|\/(?:Users|home)\/[^"]*)"/g)).map(xmlDecode))
    .filter((p) => /[\\/]/.test(p));
  if (paths.length) {
    out.push(F('medium', 'svg.paths', 'File paths from your computer',
      `${list(paths.map((p) => clip(p, 90)), 3)} — editor bookkeeping that reveals folder names and usually your username.`,
      'Inkscape: File → Save As → "Plain SVG" or "Optimized SVG"; or run the file through svgo.'));
  }
  const meta = text.match(/<metadata[\s\S]*?<\/metadata>/);
  if (meta) {
    const who = uniq(all(meta[0], /<dc:(?:creator|rights|publisher)>[\s\S]*?<dc:title>([^<]+)</g));
    if (who.length) out.push(F('medium', 'svg.author', 'Author recorded in the SVG metadata', list(who), 'Save as "Plain SVG" or run svgo.'));
  }
  const hiddenLayers = (text.match(/<g\b[^>]*>/g) || []).filter((g) => /groupmode="layer"/.test(g) && /display:\s*none/.test(g)).map((g) => (g.match(/inkscape:label="([^"]*)"/) || [])[1] || 'unnamed');
  if (hiddenLayers.length) {
    out.push(F('high', 'svg.hidden-layers', 'Hidden layers',
      `${plural(hiddenLayers.length, 'hidden layer')}: ${list(hiddenLayers.map((l) => `"${l}"`))}. They do not render but anyone can switch them back on.`,
      'Delete hidden layers before exporting.'));
  }
  return out;
}
