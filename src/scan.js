// Orchestrator: sniff the file type, run the matching detectors, return findings.
// Runs in Node and in browsers. Never modifies anything.
import { startsWith, latin1, isProbablyText, decodeText, sevRank, finding as F, SEVERITIES } from './util.js';
import { openZip } from './zip.js';
import { scanOoxml, scanOdf } from './detect/office.js';
import { scanJpeg, scanPng, scanWebp, scanTiff, scanHeif, scanVideo, scanSvg } from './detect/image.js';
import { scanPdf } from './detect/pdf.js';
import { scanText, scanBinaryPaths } from './detect/text.js';
import { scanLitter, scanArchiveNames } from './detect/litter.js';

export { SEVERITIES, sevRank };
export const VERSION = '0.1.0';

const MAX_TEXT = 24 * 1024 * 1024;

export function sniff(name, b) {
  const ext = (name.toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1] || '';
  if (startsWith(b, 'PK\x03\x04') || startsWith(b, 'PK\x05\x06')) return 'zip';
  if (latin1(b, 0, Math.min(b.length, 1024)).includes('%PDF-')) return 'pdf';
  if (startsWith(b, [0xff, 0xd8, 0xff])) return 'jpeg';
  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (startsWith(b, 'RIFF') && startsWith(b, 'WEBP', 8)) return 'webp';
  if (startsWith(b, 'II*\0') || startsWith(b, 'MM\0*')) return 'tiff';
  if (startsWith(b, 'ftyp', 4)) {
    return /^(heic|heix|hevc|mif1|msf1|avif|avis)/.test(latin1(b, 8, 12)) ? 'heif' : 'video';
  }
  if (['mov', 'mp4', 'm4v', '3gp'].includes(ext) && /^(moov|mdat|wide|free|skip)/.test(latin1(b, 4, 8))) return 'video';
  if (startsWith(b, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) return 'ole';
  if (isProbablyText(b)) return ext === 'svg' || /^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)?(<!DOCTYPE svg[^>]*>\s*)?<svg\b/.test(latin1(b, 0, Math.min(b.length, 2048))) ? 'svg' : 'text';
  return 'binary';
}

/**
 * Scan one file.
 * @param {string} name   file name or path (used for name-based checks and reporting)
 * @param {Uint8Array} bytes
 * @param {{depth?: number}} [opts]
 * @returns {Promise<{type: string, findings: object[]}>}
 */
export async function scan(name, bytes, opts = {}) {
  const depth = opts.depth || 0;
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const type = sniff(name, b);
  const findings = [...scanLitter(name, b)];
  const nested = depth < 2
    ? async (inner, innerBytes) => {
        const r = await scan(inner, innerBytes, { depth: depth + 1 });
        return r.findings.map((f) => ({ ...f, where: f.where ? `${inner} → ${f.where}` : inner }));
      }
    : null;
  try {
    if (type === 'zip') {
      const zip = openZip(b);
      if (!zip) findings.push(F('info', 'zip.unreadable', 'Could not read this archive', 'The zip directory is damaged or uses zip64.', ''));
      else if (zip.has('[Content_Types].xml')) findings.push(...(await scanOoxml(zip, { nested })));
      else if (zip.has('meta.xml') && zip.has('content.xml')) findings.push(...(await scanOdf(zip, { nested })));
      else {
        findings.push(...scanArchiveNames(zip.entries.map((e) => e.name)));
        if (zip.entries.some((e) => e.encrypted)) findings.push(F('info', 'zip.encrypted', 'Password-protected entries', 'Encrypted entries were not inspected. File names inside an encrypted zip are still visible to anyone.', ''));
        if (nested) {
          let budget = 400;
          for (const e of zip.entries) {
            if (e.name.endsWith('/') || e.encrypted || e.usize > 64 * 1024 * 1024 || --budget < 0) continue;
            try { findings.push(...(await nested(e.name, await zip.read(e)))); } catch { /* skip unreadable entry */ }
          }
        }
      }
    } else if (type === 'pdf') findings.push(...(await scanPdf(b)));
    else if (type === 'jpeg') findings.push(...(await scanJpeg(b)));
    else if (type === 'png') findings.push(...(await scanPng(b)));
    else if (type === 'webp') findings.push(...(await scanWebp(b)));
    else if (type === 'tiff') findings.push(...(await scanTiff(b)));
    else if (type === 'heif') findings.push(...(await scanHeif(b)));
    else if (type === 'video') findings.push(...(await scanVideo(b)));
    else if (type === 'svg' || type === 'text') {
      if (b.length <= MAX_TEXT) {
        const s = decodeText(b);
        if (type === 'svg') findings.push(...scanSvg(s));
        findings.push(...scanText(name, s));
      }
    } else {
      if (type === 'ole') {
        findings.push(F('medium', 'office.legacy-format', 'Old binary Office format (.doc/.xls/.ppt/.msg)',
          'These formats can retain deleted text, the last ten authors and the folders the file was saved in. stowaway only checks them for embedded paths.',
          'Save as .docx/.xlsx/.pptx and scan again, or export to PDF.'));
      }
      findings.push(...scanBinaryPaths(b));
    }
  } catch (err) {
    findings.push(F('info', 'scan.error', 'Could not fully inspect this file', String(err?.message || err), ''));
  }
  findings.sort((a, c) => sevRank(c.severity) - sevRank(a.severity));
  return { type, findings };
}

export function summarize(results) {
  const counts = { high: 0, medium: 0, low: 0, info: 0 };
  for (const r of results) for (const f of r.findings) counts[f.severity]++;
  return counts;
}
