// Word / Excel / PowerPoint (OOXML) and OpenDocument files.
import { attr, cutPairs, pairs, tagRe, tagText, count, all, clip, list, uniq, plural, stripTags, xmlDecode, utf16le, humanSize, finding as F } from '../util.js';

const FIX_INSPECT =
  'Word/Excel/PowerPoint on Windows: File → Info → Check for Issues → Inspect Document → Remove All. ' +
  'On Mac: Tools → Protect Document → "Remove personal information from this file on save". Or export to PDF and re-run stowaway on the PDF.';

const isLocalPath = (t) => /^(file:|[a-z]:[\\/]|\\\\|\/(Users|home|Volumes)\/)/i.test(t);
const texts = (xml, tag) => all(xml, new RegExp(`<${tag}(?:\\s[^<>]*)?>([^<]*)</${tag}>`, 'g')).map(xmlDecode);

export async function scanOoxml(zip, ctx) {
  const out = [];
  const names = zip.entries.map((e) => e.name);
  const kind = names.some((n) => n.startsWith('word/')) ? 'docx'
    : names.some((n) => n.startsWith('xl/')) ? 'xlsx'
    : names.some((n) => n.startsWith('ppt/')) ? 'pptx' : 'ooxml';

  // ---- document properties -------------------------------------------------
  const core = await zip.text('docProps/core.xml');
  if (core) {
    const creator = tagText(core, 'dc:creator');
    const last = tagText(core, 'cp:lastModifiedBy');
    if (creator || last) {
      out.push(F('medium', 'office.author', 'Author names in the file properties',
        [creator && `Created by: ${creator}`, last && `Last saved by: ${last}`].filter(Boolean).join(' · '),
        FIX_INSPECT, 'docProps/core.xml'));
    }
    const bits = [];
    const created = tagText(core, 'dcterms:created'), modified = tagText(core, 'dcterms:modified');
    const rev = tagText(core, 'cp:revision'), printed = tagText(core, 'cp:lastPrinted');
    if (created) bits.push(`created ${created}`);
    if (modified) bits.push(`modified ${modified}`);
    if (printed) bits.push(`last printed ${printed}`);
    if (rev) bits.push(`revision ${rev}`);
    for (const t of ['dc:title', 'dc:subject', 'cp:keywords', 'dc:description', 'cp:category']) {
      const v = tagText(core, t);
      if (v) bits.push(`${t.split(':')[1]}: "${clip(v, 60)}"`);
    }
    if (bits.length) out.push(F('low', 'office.properties', 'Timestamps and descriptive properties', bits.join(' · '), FIX_INSPECT, 'docProps/core.xml'));
  }
  const app = await zip.text('docProps/app.xml');
  if (app) {
    const company = tagText(app, 'Company'), manager = tagText(app, 'Manager');
    if (company || manager) {
      out.push(F('medium', 'office.company', 'Organisation named in the file properties',
        [company && `Company: ${company}`, manager && `Manager: ${manager}`].filter(Boolean).join(' · '), FIX_INSPECT, 'docProps/app.xml'));
    }
    const bits = [];
    const tt = parseInt(tagText(app, 'TotalTime'), 10);
    if (tt > 0) bits.push(`total editing time ${tt >= 60 ? `${Math.floor(tt / 60)} h ${tt % 60} min` : `${tt} min`}`);
    const tpl = tagText(app, 'Template');
    if (tpl && !/^Normal(\.dotm)?$/i.test(tpl)) bits.push(`template "${clip(tpl, 80)}"`);
    const appName = tagText(app, 'Application'), ver = tagText(app, 'AppVersion');
    if (appName) bits.push(`made with ${appName}${ver ? ' ' + ver : ''}`);
    const hb = tagText(app, 'HyperlinkBase');
    if (hb) bits.push(`hyperlink base "${clip(hb, 80)}"`);
    if (bits.length) out.push(F('low', 'office.app', 'Editing time and software details', bits.join(' · '), FIX_INSPECT, 'docProps/app.xml'));
  }
  const custom = await zip.text('docProps/custom.xml');
  if (custom) {
    const props = [...pairs(custom, tagRe('property', 'name'), '</property>')]
      .map((p) => `${attr(p.open, 'name')}=${clip(stripTags(p.inner), 50)}`);
    if (props.length) {
      out.push(F('low', 'office.custom-properties', 'Custom document properties',
        `${plural(props.length, 'property', 'properties')}: ${list(props, 4)}. These often carry internal labels, tenant IDs or system names.`,
        FIX_INSPECT, 'docProps/custom.xml'));
    }
  }
  if (names.some((n) => /^docProps\/thumbnail\./i.test(n))) {
    out.push(F('low', 'office.thumbnail', 'Embedded preview thumbnail',
      'A snapshot of the first page is stored separately and can lag behind your latest edits.', FIX_INSPECT));
  }
  if (names.some((n) => /vbaProject\.bin$/i.test(n))) {
    out.push(F('medium', 'office.macros', 'Contains macros (VBA code)',
      'Macro source travels with the file, including comments and any paths or names in the code. Recipients will also get a security warning.',
      'Save as a macro-free format (.docx/.xlsx/.pptx) if the macros are not needed.'));
  }

  // ---- relationships: links to local files and remote templates ---------------
  const local = [], remote = [];
  for (const n of names.filter((x) => x.endsWith('.rels'))) {
    const rels = await zip.text(n);
    if (!rels) continue;
    for (const tag of rels.match(tagRe('Relationship')) || []) {
      if (attr(tag, 'TargetMode') !== 'External') continue;
      const target = attr(tag, 'Target') || '';
      const type = (attr(tag, 'Type') || '').split('/').pop();
      if (isLocalPath(target)) local.push(target);
      else if (/^https?:/i.test(target) && type !== 'hyperlink') remote.push(`${type}: ${target}`);
    }
  }
  if (local.length) {
    out.push(F('medium', 'office.local-links', 'Links to files on your computer or network',
      `${plural(uniq(local).length, 'path')} stored in the file: ${list(local.map((t) => clip(t, 90)), 3)}. These reveal folder names, usernames and server names.`,
      'Break the links (Data → Edit Links → Break Link in Excel; detach the template in Word) and save.'));
  }
  if (remote.length) {
    out.push(F('medium', 'office.remote-content', 'Loads content from the internet when opened',
      `${list(remote.map((t) => clip(t, 100)), 3)}. The server behind that address learns when and where the file is opened.`,
      'Embed the content instead of linking it, or remove the link.'));
  }

  // ---- embedded objects and media -----------------------------------------------
  const embedded = zip.entries.filter((e) => /^(word|xl|ppt)\/embeddings\//.test(e.name));
  if (embedded.length) {
    out.push(F('medium', 'office.embedded', 'Embedded files inside the document',
      `${plural(embedded.length, 'embedded object')}: ${list(embedded.map((e) => `${e.name.split('/').pop()} (${humanSize(e.usize)})`), 4)}. ` +
      'A pasted chart usually brings its entire source workbook along, not just the picture.',
      'Paste charts and tables as pictures (Paste Special → Picture) when the recipient should not get the underlying data.'));
  }
  if (ctx.nested) {
    const inner = zip.entries.filter((e) =>
      /^(word|xl|ppt)\/(media|embeddings)\/.+\.(jpe?g|png|tiff?|webp|heic|mp4|mov|docx|xlsx|pptx|pdf|svg)$/i.test(e.name)).slice(0, 150);
    for (const e of inner) {
      try { out.push(...(await ctx.nested(e.name, await zip.read(e)))); } catch { /* unreadable entry */ }
    }
  }

  // ---- cropped pictures (all three apps keep the full original) --------------------
  let cropped = 0;
  const bodyParts = names.filter((n) => /^(word\/(document|header\d*|footer\d*)\.xml|ppt\/slides\/slide\d+\.xml|xl\/drawings\/drawing\d+\.xml)$/.test(n));
  const bodies = {};
  for (const n of bodyParts) {
    const x = await zip.text(n);
    if (!x) continue;
    bodies[n] = x;
    cropped += count(x, /<a:srcRect\b[^<>]*\b[ltrb]="-?[1-9]/g);
  }
  if (cropped) {
    out.push(F('medium', 'office.cropped-images', 'Cropped pictures still contain the cropped-away parts',
      `${plural(cropped, 'picture')} cropped inside the document. Cropping only hides: anyone can reset the crop and see the whole image.`,
      'Select a picture → Picture Format → Compress Pictures → tick "Delete cropped areas of pictures" (untick "apply only to this picture").'));
  }

  if (kind === 'docx') await docx(zip, names, bodies, out);
  if (kind === 'xlsx') await xlsx(zip, names, out);
  if (kind === 'pptx') await pptx(zip, names, bodies, out);
  return out;
}

async function docx(zip, names, bodies, out) {
  const parts = { ...bodies };
  for (const n of ['word/footnotes.xml', 'word/endnotes.xml']) {
    const x = await zip.text(n);
    if (x) parts[n] = x;
  }
  let ins = 0, del = 0, moves = 0, fmt = 0;
  const authors = [], deleted = [], hidden = [];
  for (const x of Object.values(parts)) {
    ins += count(x, /<w:ins[ >]/g);
    del += count(x, /<w:del[ >]/g);
    moves += count(x, /<w:moveFrom[ >]/g);
    fmt += count(x, /<w:(?:rPrChange|pPrChange|sectPrChange|tblPrChange)[ >]/g);
    authors.push(...all(x, /<w:(?:ins|del|moveFrom|moveTo|rPrChange|pPrChange)\b[^<>]*\bw:author="([^"]*)"/g).map(xmlDecode));
    deleted.push(...texts(x, 'w:delText'));
    if (x.includes('<w:vanish')) {
      for (const { all: run } of pairs(x, /<w:r[ >]/g, '</w:r>')) {
        if (/<w:vanish(?:\s*\/>|\s+w:val="(?:1|true|on)")/.test(run)) hidden.push(texts(run, 'w:t').join(''));
      }
    }
  }
  if (ins + del + moves > 0) {
    const delText = deleted.join('').trim();
    out.push(F('high', 'docx.tracked-changes', 'Tracked changes are still in the document',
      `${plural(ins, 'insertion')}, ${plural(del, 'deletion')}${moves ? `, ${plural(moves, 'move')}` : ''}` +
      (authors.length ? ` by ${list(authors)}` : '') +
      (delText ? `. Deleted text the reader can restore: "${clip(delText, 160)}"` : '') + '.',
      'Review → Accept (or Reject) All Changes, then save. Switching the view to "No Markup" only hides them.'));
  } else if (fmt > 0) {
    out.push(F('medium', 'docx.tracked-formatting', 'Tracked formatting changes with author names',
      `${plural(fmt, 'formatting change')}${authors.length ? ` by ${list(authors)}` : ''}.`,
      'Review → Accept All Changes, then save.'));
  }
  const hiddenText = hidden.join(' ').trim();
  if (hiddenText) {
    out.push(F('high', 'docx.hidden-text', 'Text formatted as hidden',
      `${hiddenText.length} characters are invisible on screen and in print but present in the file: "${clip(hiddenText, 160)}".`,
      'Home → ¶ (Show/Hide) to see it; delete it or use Inspect Document → Hidden Text → Remove All.'));
  }

  const comments = await zip.text('word/comments.xml');
  if (comments) {
    const tags = comments.match(tagRe('w:comment')) || [];
    if (tags.length) {
      const who = tags.map((t) => attr(t, 'w:author'));
      const sample = texts(comments, 'w:t').join(' ');
      out.push(F('high', 'docx.comments', 'Comments are still in the document',
        `${plural(tags.length, 'comment')}${uniq(who).length ? ` by ${list(who)}` : ''}: "${clip(sample, 160)}".`,
        'Review → Delete → Delete All Comments in Document, then save.', 'word/comments.xml'));
    }
  }
  const people = await zip.text('word/people.xml');
  if (people) {
    const ids = all(people, /<w15:presenceInfo\b[^<>]*\bw15:userId="([^"]*)"/g).map(xmlDecode);
    const ppl = all(people, /<w15:person\b[^<>]*\bw15:author="([^"]*)"/g).map(xmlDecode);
    if (ppl.length) {
      out.push(F('medium', 'docx.people', 'List of everyone who commented or edited',
        `${list(ppl)}${ids.length ? ` · account IDs: ${list(ids.map((i) => clip(i, 60)), 3)}` : ''}.`, FIX_INSPECT, 'word/people.xml'));
    }
  }
  const settings = await zip.text('word/settings.xml');
  if (settings) {
    if (/<w:mailMerge\b/.test(settings)) {
      const q = settings.match(/<w:query\b[^<>]*\bw:val="([^"]*)"/);
      out.push(F('medium', 'docx.mail-merge', 'Mail-merge connection to a data source',
        `The document remembers where its recipient list lives${q ? ` (query: "${clip(xmlDecode(q[1]), 100)}")` : ''}.`,
        'Mailings → Start Mail Merge → Normal Word Document, then save.', 'word/settings.xml'));
    }
    const rsids = count(settings, /<w:rsid\b/g);
    if (rsids > 1) {
      out.push(F('info', 'docx.rsids', 'Editing-session fingerprints (rsids)',
        `${rsids} revision-session IDs. They cannot identify you by themselves, but they can show that two documents share an ancestor.`,
        'File → Options → Trust Center → Privacy Options → untick "Store random numbers to improve Combine accuracy".', 'word/settings.xml'));
    }
  }
}

async function xlsx(zip, names, out) {
  const wb = (await zip.text('xl/workbook.xml')) || '';
  const rels = (await zip.text('xl/_rels/workbook.xml.rels')) || '';
  const target = {};
  for (const t of rels.match(tagRe('Relationship')) || []) target[attr(t, 'Id')] = attr(t, 'Target');
  const sheets = (wb.match(tagRe('sheet')) || []).map((t) => ({
    name: attr(t, 'name'), state: attr(t, 'state') || 'visible', file: target[attr(t, 'r:id')],
  }));
  const hiddenSheets = sheets.filter((s) => s.state !== 'visible');
  if (hiddenSheets.length) {
    out.push(F('high', 'xlsx.hidden-sheets', 'Hidden sheets',
      `${plural(hiddenSheets.length, 'hidden sheet')}: ${list(hiddenSheets.map((s) => `"${s.name}"${s.state === 'veryHidden' ? ' (very hidden — not listed in the Unhide dialog)' : ''}`))}. Anyone can unhide them.`,
      'Right-click a sheet tab → Unhide, then delete what should not be shared. "Very hidden" sheets need the VBA editor or Inspect Document.'));
  }
  const abs = wb.match(/<x15ac:absPath\b[^<>]*\burl="([^"]*)"/);
  if (abs) {
    out.push(F('medium', 'xlsx.saved-path', 'Folder the workbook was last saved in',
      `"${clip(xmlDecode(abs[1]), 120)}" — reveals your folder structure and often your username.`, FIX_INSPECT, 'xl/workbook.xml'));
  }
  const hiddenNames = count(wb, /<definedName\b[^<>]*\bhidden="(?:1|true)"/g);
  if (hiddenNames) out.push(F('low', 'xlsx.hidden-names', 'Hidden defined names', `${plural(hiddenNames, 'hidden named range')}.`, FIX_INSPECT));

  const rowsBySheet = [];
  for (const s of sheets) {
    if (!s.file) continue;
    const path = s.file.startsWith('/') ? s.file.slice(1) : 'xl/' + s.file;
    const e = zip.get(path);
    if (!e || e.usize > 80 * 1024 * 1024) continue;
    const x = await zip.text(path);
    if (!x) continue;
    const rows = count(x, /<row\b[^<>]*\shidden="(?:1|true)"/g);
    let cols = 0;
    for (const c of x.match(/<col\b[^<>]*\shidden="(?:1|true)"[^<>]*>/g) || []) {
      cols += Math.max(1, (parseInt(attr(c, 'max'), 10) || 0) - (parseInt(attr(c, 'min'), 10) || 0) + 1);
    }
    if (rows || cols) rowsBySheet.push(`"${s.name}": ${[rows && plural(rows, 'row'), cols && plural(cols, 'column')].filter(Boolean).join(', ')}`);
  }
  if (rowsBySheet.length) {
    out.push(F('medium', 'xlsx.hidden-rows-cols', 'Hidden or filtered-out rows and columns',
      `${list(rowsBySheet, 4)}. Hidden and filtered rows are still in the file.`,
      'Select all → right-click → Unhide (and clear filters), then delete what should not be shared.'));
  }

  let cacheRows = 0;
  const refreshedBy = [];
  for (const n of names.filter((x) => /^xl\/pivotCache\/pivotCache(Records|Definition)\d+\.xml$/.test(x))) {
    const x = await zip.text(n);
    if (!x) continue;
    if (n.includes('Records')) cacheRows += count(x, /<r>|<r\s/g);
    else { const r = x.match(/\brefreshedBy="([^"]*)"/); if (r) refreshedBy.push(xmlDecode(r[1])); }
  }
  if (cacheRows) {
    out.push(F('high', 'xlsx.pivot-cache', 'Pivot table carries a full copy of its source data',
      `${plural(cacheRows, 'cached source row')} are stored with the pivot table — still there even if you deleted the sheet the data came from. Double-clicking a pivot total recreates them.` +
      (refreshedBy.length ? ` Last refreshed by ${list(refreshedBy)}.` : ''),
      'PivotTable Analyze → Options → Data → untick "Save source data with file", or paste the pivot as values.'));
  } else if (refreshedBy.length) {
    out.push(F('medium', 'xlsx.pivot-author', 'Pivot table records who refreshed it', `Refreshed by ${list(refreshedBy)}.`, 'Paste the pivot table as values.'));
  }

  const conn = await zip.text('xl/connections.xml');
  if (conn) {
    const strings = all(conn, /\bconnection="([^"]*)"/g).map(xmlDecode);
    const urls = all(conn, /<webPr\b[^<>]*\burl="([^"]*)"/g).concat(all(conn, /<textPr\b[^<>]*\bsourceFile="([^"]*)"/g)).map(xmlDecode);
    const cmds = all(conn, /\bcommand="([^"]*)"/g).map(xmlDecode);
    const n = count(conn, /<connection\b/g);
    const hasPw = strings.some((s) => /\b(password|pwd)\s*=\s*[^;]+/i.test(s));
    if (n) {
      const safe = strings.map((s) => s.replace(/\b(password|pwd)\s*=\s*[^;]*/gi, '$1=…'));
      out.push(F(hasPw ? 'high' : 'medium', 'xlsx.connections', hasPw ? 'Data connection with a saved password' : 'Data connections to databases or files',
        `${plural(n, 'connection')}: ${list([...safe, ...urls].map((s) => clip(s, 110)), 2)}${cmds.length ? ` · query: "${clip(cmds[0], 80)}"` : ''}. Server names, database names and queries travel with the file.`,
        'Data → Queries & Connections → delete the connections (values stay), then save.', 'xl/connections.xml'));
    }
  }
  if (names.some((n) => /^xl\/externalLinks\/externalLink\d+\.xml$/.test(n))) {
    out.push(F('medium', 'xlsx.external-links', 'Cached values from other workbooks',
      `${plural(names.filter((n) => /^xl\/externalLinks\/externalLink\d+\.xml$/.test(n)).length, 'linked workbook')}. Excel keeps a copy of the linked cells plus the path to each source file.`,
      'Data → Edit Links → Break Link, then save.'));
  }
  const persons = await zip.text('xl/persons/person.xml');
  if (persons) {
    const ppl = (persons.match(tagRe('person')) || []).map((t) => [attr(t, 'displayName'), attr(t, 'userId')].filter(Boolean).join(' <') + (attr(t, 'userId') ? '>' : ''));
    if (ppl.length) out.push(F('medium', 'xlsx.persons', 'Names and account IDs of commenters', `${list(ppl.map((p) => clip(p, 70)), 4)}.`, FIX_INSPECT, 'xl/persons/person.xml'));
  }
  let nComments = 0;
  const cAuthors = [];
  let cSample = '';
  for (const n of names.filter((x) => /^xl\/(comments\d*\.xml|comments\/[^/]+\.xml|threadedComments\/[^/]+\.xml)$/.test(x))) {
    const x = await zip.text(n);
    if (!x) continue;
    nComments += count(x, /<(?:comment|threadedComment)\b/g);
    cAuthors.push(...texts(x, 'author'));
    cSample ||= texts(x, 't').concat(texts(x, 'text')).join(' ');
  }
  if (nComments) {
    out.push(F('high', 'xlsx.comments', 'Cell comments and notes',
      `${plural(nComments, 'comment')}${uniq(cAuthors).length ? ` by ${list(cAuthors)}` : ''}: "${clip(cSample, 140)}".`,
      'Review → Delete (comments) on each sheet, or Inspect Document → Comments → Remove All.'));
  }
  if (names.some((n) => /^customXml\/item\d+\.xml$/.test(n))) {
    for (const n of names.filter((x) => /^customXml\/item\d+\.xml$/.test(x))) {
      const x = await zip.text(n, 8 * 1024 * 1024);
      if (x && x.includes('DataMashup')) {
        out.push(F('medium', 'xlsx.power-query', 'Power Query definitions',
          'The queries used to import data are stored in the file, including source paths, server names and transformation steps.',
          'Data → Queries & Connections → delete the queries, then save.', n));
        break;
      }
    }
  }
  const printers = [];
  for (const e of zip.entries.filter((x) => /^xl\/printerSettings\/.+\.bin$/.test(x.name)).slice(0, 5)) {
    try {
      const b = await zip.read(e);
      const name = utf16le(b.subarray(0, 64)).split('\0')[0].trim();
      if (name && /^[\x20-\x7e\u00a0-\uffff]+$/.test(name)) printers.push(name);
    } catch { /* ignore */ }
  }
  if (printers.length) {
    out.push(F('low', 'xlsx.printer', 'Name of your printer', `"${list(printers, 3)}" — printer names often include office locations or network names.`, FIX_INSPECT));
  }
}

async function pptx(zip, names, bodies, out) {
  const notes = [];
  for (const n of names.filter((x) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(x))) {
    let x = await zip.text(n);
    if (!x) continue;
    x = cutPairs(x, /<a:fld\b/g, '</a:fld>');
    const t = texts(x, 'a:t').join(' ').trim();
    if (t) notes.push(t);
  }
  if (notes.length) {
    out.push(F('high', 'pptx.notes', 'Speaker notes',
      `${plural(notes.length, 'slide')} with notes: "${clip(notes[0], 160)}".`,
      'File → Info → Inspect Document → Presentation Notes → Remove All. (Exporting to PDF drops them unless you choose "Notes pages".)'));
  }
  const slides = Object.entries(bodies).filter(([n]) => n.startsWith('ppt/slides/'));
  const hidden = slides.filter(([, x]) => /<p:sld\b[^<>]*\sshow="(?:0|false)"/.test(x)).length;
  if (hidden) {
    out.push(F('high', 'pptx.hidden-slides', 'Hidden slides',
      `${plural(hidden, 'hidden slide')} of ${slides.length}. They are skipped when presenting but are fully visible to anyone who opens the file.`,
      'Delete the hidden slides (they show greyed-out with a struck-through number in the slide list).'));
  }
  const pres = (await zip.text('ppt/presentation.xml')) || '';
  const sz = pres.match(/<p:sldSz\b[^<>]*>/);
  if (sz) {
    const W = parseInt(attr(sz[0], 'cx'), 10), H = parseInt(attr(sz[0], 'cy'), 10);
    let off = 0;
    for (const [, x] of slides) {
      const flat = cutPairs(x, '<p:grpSp>', '</p:grpSp>');
      for (const m of flat.matchAll(/<a:off x="(-?\d+)" y="(-?\d+)"\s*\/>\s*<a:ext cx="(\d+)" cy="(\d+)"\s*\/>/g)) {
        const [x0, y0, w, h] = m.slice(1).map(Number);
        if (w > 0 && h > 0 && (x0 >= W || y0 >= H || x0 + w <= 0 || y0 + h <= 0)) off++;
      }
    }
    if (off) {
      out.push(F('medium', 'pptx.off-slide', 'Objects parked outside the slide area',
        `${plural(off, 'object')} ${off === 1 ? 'sits' : 'sit'} entirely off the edge of a slide: invisible when presenting, visible to anyone editing the file.`,
        'Zoom out in the editor, delete the leftovers, or use Inspect Document → Off-Slide Content.'));
    }
  }
  let nComments = 0;
  for (const n of names.filter((x) => /^ppt\/comments\/.+\.xml$/.test(x))) {
    const x = await zip.text(n);
    if (x) nComments += count(x, /<(?:p:cm|p188:cm)\b/g);
  }
  const authorsXml = ((await zip.text('ppt/commentAuthors.xml')) || '') + ((await zip.text('ppt/authors.xml')) || '');
  const who = all(authorsXml, /<(?:p:cmAuthor|p188:author)\b[^<>]*\bname="([^"]*)"/g).map(xmlDecode);
  if (nComments || who.length) {
    out.push(F(nComments ? 'high' : 'medium', 'pptx.comments', nComments ? 'Comments are still in the presentation' : 'Names of past commenters',
      `${nComments ? plural(nComments, 'comment') : 'No comments left, but the author list remains'}${who.length ? ` · ${list(who)}` : ''}.`,
      'Review → Delete → Delete All Comments in This Presentation; Inspect Document removes the author list.'));
  }
}

// ---- OpenDocument (LibreOffice) -----------------------------------------------------
export async function scanOdf(zip, ctx) {
  const out = [];
  const FIX = 'LibreOffice: File → Properties → General → untick "Apply user data" and Reset Properties; Tools → Options → Security → Options → "Remove personal information on saving".';
  const meta = await zip.text('meta.xml');
  if (meta) {
    const who = uniq([tagText(meta, 'meta:initial-creator'), tagText(meta, 'dc:creator')]);
    if (who.length) out.push(F('medium', 'office.author', 'Author names in the file properties', list(who), FIX, 'meta.xml'));
    const bits = [];
    const dur = tagText(meta, 'meta:editing-duration'), gen = tagText(meta, 'meta:generator'), cyc = tagText(meta, 'meta:editing-cycles');
    if (dur) bits.push(`editing time ${dur}`);
    if (cyc) bits.push(`saved ${cyc} times`);
    if (gen) bits.push(`made with ${clip(gen, 60)}`);
    const ud = all(meta, /<meta:user-defined\b[^<>]*meta:name="([^"]*)"/g);
    if (ud.length) bits.push(`custom properties: ${list(ud)}`);
    if (bits.length) out.push(F('low', 'office.app', 'Editing time and software details', bits.join(' · '), FIX, 'meta.xml'));
  }
  const content = await zip.text('content.xml');
  if (content) {
    const regions = count(content, /<text:changed-region\b/g);
    if (regions) {
      const delText = [...pairs(content, '<text:deletion>', '</text:deletion>')]
        .map((d) => stripTags(cutPairs(d.all, '<office:change-info>', '</office:change-info>'))).join(' ');
      const who = texts(pairs(content, '<text:tracked-changes', '</text:tracked-changes>').next().value?.all || '', 'dc:creator');
      out.push(F('high', 'odf.tracked-changes', 'Tracked changes are still in the document',
        `${plural(regions, 'tracked change')}${who.length ? ` by ${list(who)}` : ''}${delText.trim() ? `. Deleted text: "${clip(delText, 160)}"` : ''}.`,
        'Edit → Track Changes → Accept All (or Reject All), then save.'));
    }
    const ann = [...pairs(content, /<office:annotation\b/g, '</office:annotation>')].map((p) => p.all);
    if (ann.length) {
      out.push(F('high', 'odf.comments', 'Comments are still in the document',
        `${plural(ann.length, 'comment')} by ${list(ann.map((a) => tagText(a, 'dc:creator'))) || 'unknown'}: "${clip(stripTags(['dc:creator', 'dc:date'].reduce((a, t) => cutPairs(a, `<${t}>`, `</${t}>`), ann[0])), 140)}".`,
        'Right-click a comment → Delete All Comments, then save.'));
    }
    const hiddenSecs = count(content, /\btext:display="none"/g);
    if (hiddenSecs) out.push(F('high', 'odf.hidden-text', 'Hidden sections or paragraphs', `${plural(hiddenSecs, 'hidden block')} of text.`, 'View → Field Hidden Paragraphs / Format → Sections to reveal, then delete.'));
    const styles = (await zip.text('styles.xml')) || '';
    const hiddenStyles = [...(content + styles).matchAll(/(<style:style\b[^<>]*>)\s*<style:table-properties\b([^<>]*)/g)]
      .filter((m) => attr(m[1], 'style:family') === 'table' && attr(m[2], 'table:display') === 'false').map((m) => attr(m[1], 'style:name'));
    if (hiddenStyles.length) {
      const hiddenTables = (content.match(tagRe('table:table')) || []).filter((t) => hiddenStyles.includes(attr(t, 'table:style-name'))).map((t) => attr(t, 'table:name'));
      if (hiddenTables.length) out.push(F('high', 'ods.hidden-sheets', 'Hidden sheets', `${list(hiddenTables.map((n) => `"${n}"`))}. Anyone can unhide them.`, 'Sheet → Show Sheet, then delete what should not be shared.'));
    }
  }
  if (zip.has('Thumbnails/thumbnail.png')) out.push(F('low', 'office.thumbnail', 'Embedded preview thumbnail', 'A snapshot of the first page is stored separately.', FIX));
  if (ctx.nested) {
    for (const e of zip.entries.filter((x) => /^Pictures\/.+\.(jpe?g|png|tiff?|webp)$/i.test(x.name)).slice(0, 150)) {
      try { out.push(...(await ctx.nested(e.name, await zip.read(e)))); } catch { /* ignore */ }
    }
  }
  return out;
}
