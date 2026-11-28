import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { scan } from '../src/scan.js';
import { zip, gpsJpeg, jpeg, png, pdf, cat, bytes, CT } from './helpers.js';

const codes = async (name, b) => (await scan(name, bytes(b))).findings.map((f) => f.code);
const get = async (name, b, code) => (await scan(name, bytes(b))).findings.find((f) => f.code === code);

test('clean files produce no findings', async () => {
  assert.deepEqual(await codes('notes.txt', 'Meeting moved to Thursday.\nBring the charts.\n'), []);
  assert.deepEqual(await codes('pixel.png', png()), []);
  assert.deepEqual(await codes('plain.jpg', jpeg()), []);
  assert.deepEqual(await codes('clean.pdf', pdf('1 0 obj << /Type /Catalog >> endobj')), []);
});

test('jpeg: GPS coordinates are decoded', async () => {
  const f = await get('IMG_0001.jpg', gpsJpeg(), 'image.gps');
  assert.equal(f.severity, 'high');
  assert.match(f.detail, /55\.67610, 12\.56830/);
  assert.ok((await codes('IMG_0001.jpg', gpsJpeg())).includes('image.camera'));
});

test('jpeg: motion-photo video and unknown trailing data', async () => {
  const video = cat([0, 0, 0, 24], 'ftypmp42', new Uint8Array(64));
  assert.ok((await codes('a.jpg', jpeg({ trailing: video }))).includes('image.motion-photo'));
  assert.ok((await codes('a.jpg', jpeg({ trailing: new Uint8Array(500).fill(7) }))).includes('image.trailing-data'));
});

test('png: text chunks, AI parameters and data after IEND', async () => {
  const c = await codes('shot.png', png({ text: { Author: 'Dana Example', parameters: 'a cat, masterpiece Steps: 30' }, trailing: new Uint8Array(2048).fill(9) }));
  assert.ok(c.includes('image.text-chunks'));
  assert.ok(c.includes('image.ai-parameters'));
  assert.ok(c.includes('image.trailing-data'));
});

test('docx: tracked changes, comments, hidden text, author, nested photo GPS', async () => {
  const doc = zip({
    '[Content_Types].xml': CT,
    'docProps/core.xml': '<cp:coreProperties><dc:creator>Dana Example</dc:creator><cp:lastModifiedBy>Sam Other</cp:lastModifiedBy></cp:coreProperties>',
    'docProps/app.xml': '<Properties><Company>Initech</Company><TotalTime>135</TotalTime></Properties>',
    'word/document.xml': '<w:document><w:body><w:p>' +
      '<w:ins w:id="1" w:author="Dana Example"><w:r><w:t>new price</w:t></w:r></w:ins>' +
      '<w:del w:id="2" w:author="Sam Other"><w:r><w:delText>we could go as low as 40k</w:delText></w:r></w:del>' +
      '<w:r><w:rPr><w:vanish/></w:rPr><w:t>internal: do not quote</w:t></w:r>' +
      '<w:r><w:t>Visible text</w:t></w:r></w:p></w:body></w:document>',
    'word/comments.xml': '<w:comments><w:comment w:id="0" w:author="Sam Other"><w:p><w:r><w:t>Legal has not approved this</w:t></w:r></w:p></w:comment></w:comments>',
    'word/media/image1.jpeg': gpsJpeg(),
  });
  const r = await scan('offer.docx', doc);
  const by = Object.fromEntries(r.findings.map((f) => [f.code, f]));
  assert.match(by['docx.tracked-changes'].detail, /1 insertion, 1 deletion by Dana Example, Sam Other/);
  assert.match(by['docx.tracked-changes'].detail, /as low as 40k/);
  assert.match(by['docx.comments'].detail, /Legal has not approved/);
  assert.match(by['docx.hidden-text'].detail, /do not quote/);
  assert.match(by['office.author'].detail, /Dana Example.*Sam Other/);
  assert.match(by['office.company'].detail, /Initech/);
  assert.equal(by['image.gps'].where, 'word/media/image1.jpeg');
  assert.equal(r.findings[0].severity, 'high');
});

test('docx: a clean document only reports nothing', async () => {
  const doc = zip({ '[Content_Types].xml': CT, 'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>Hello</w:t></w:r></w:p></w:body></w:document>' });
  assert.deepEqual(await codes('clean.docx', doc), []);
});

test('xlsx: hidden sheets, hidden rows, pivot cache, connections, saved path', async () => {
  const wb = zip({
    '[Content_Types].xml': CT,
    'xl/workbook.xml': '<workbook><mc:AlternateContent><x15ac:absPath url="C:\\Users\\dana\\Documents\\Deals\\"/></mc:AlternateContent><sheets>' +
      '<sheet name="Summary" sheetId="1" r:id="rId1"/><sheet name="Salaries" sheetId="2" state="veryHidden" r:id="rId2"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': '<worksheet><cols><col min="3" max="5" hidden="1"/></cols><sheetData><row r="1"/><row r="2" hidden="1"/><row r="3" hidden="1"/></sheetData></worksheet>',
    'xl/worksheets/sheet2.xml': '<worksheet><sheetData/></worksheet>',
    'xl/pivotCache/pivotCacheRecords1.xml': '<pivotCacheRecords><r><s v="a"/></r><r><s v="b"/></r><r><s v="c"/></r></pivotCacheRecords>',
    'xl/pivotCache/pivotCacheDefinition1.xml': '<pivotCacheDefinition refreshedBy="Dana Example"/>',
    'xl/connections.xml': '<connections><connection id="1" name="crm"><dbPr connection="Provider=SQLOLEDB;Data Source=sql01.corp;User ID=sa;Password=hunter2secret" command="SELECT * FROM deals"/></connection></connections>',
  });
  const r = await scan('q3.xlsx', wb);
  const by = Object.fromEntries(r.findings.map((f) => [f.code, f]));
  assert.match(by['xlsx.hidden-sheets'].detail, /"Salaries" \(very hidden/);
  assert.match(by['xlsx.hidden-rows-cols'].detail, /"Summary": 2 rows, 3 columns/);
  assert.match(by['xlsx.pivot-cache'].detail, /3 cached source rows/);
  assert.equal(by['xlsx.connections'].severity, 'high');
  assert.ok(!by['xlsx.connections'].detail.includes('hunter2secret'), 'passwords are never echoed');
  assert.match(by['xlsx.saved-path'].detail, /Users\\dana/);
});

test('pptx: speaker notes, hidden slides, off-slide objects, cropped pictures', async () => {
  const deck = zip({
    '[Content_Types].xml': CT,
    'ppt/presentation.xml': '<p:presentation><p:sldSz cx="12192000" cy="6858000"/></p:presentation>',
    'ppt/slides/slide1.xml': '<p:sld><p:cSld><p:spTree><p:sp><p:spPr><a:xfrm><a:off x="13000000" y="100"/><a:ext cx="500" cy="500"/></a:xfrm></p:spPr></p:sp>' +
      '<p:pic><p:blipFill><a:srcRect l="25000" r="10000"/></p:blipFill></p:pic></p:spTree></p:cSld></p:sld>',
    'ppt/slides/slide2.xml': '<p:sld show="0"><p:cSld/></p:sld>',
    'ppt/notesSlides/notesSlide1.xml': '<p:notes><a:p><a:r><a:t>If they ask about churn, change the subject</a:t></a:r><a:fld type="slidenum"><a:t>1</a:t></a:fld></a:p></p:notes>',
  });
  const c = await codes('pitch.pptx', deck);
  for (const code of ['pptx.notes', 'pptx.hidden-slides', 'pptx.off-slide', 'office.cropped-images']) assert.ok(c.includes(code), code);
});

test('pdf: metadata, comments, incremental saves, unapplied redactions', async () => {
  const body = '1 0 obj << /Author (Dana Example) /Title (Microsoft Word - offer_v7_SAMS_COMMENTS.docx) /Producer (Word) >> endobj\n' +
    '2 0 obj << /Type /Annot /Subtype /Text /T (Sam Other) /Contents (cut this paragraph before it goes out) >> endobj\n' +
    '3 0 obj << /Type /Annot /Subtype /Redact /Rect [0 0 1 1] >> endobj';
  const r = await scan('offer.pdf', pdf(body, { saves: 3 }));
  const by = Object.fromEntries(r.findings.map((f) => [f.code, f]));
  assert.match(by['pdf.author'].detail, /Dana Example/);
  assert.equal(by['pdf.properties'].severity, 'medium');
  assert.match(by['pdf.comments'].detail, /Sam Other.*cut this paragraph/);
  assert.match(by['pdf.incremental-saves'].detail, /2 times/);
  assert.ok(by['pdf.unapplied-redactions']);
});

test('pdf: metadata inside a compressed object stream, UTF-16 hex string', async () => {
  const hex = 'FEFF' + [...'Zoë Q'].map((ch) => ch.charCodeAt(0).toString(16).padStart(4, '0')).join('');
  const inner = new Uint8Array(deflateSync(Buffer.from(`<< /Author <${hex}> >>`, 'latin1')));
  const file = cat('%PDF-1.5\n5 0 obj << /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode /Length ', String(inner.length), ' >>\nstream\n', inner, '\nendstream endobj\n%%EOF\n');
  assert.match((await get('x.pdf', file, 'pdf.author')).detail, /Zoë Q/);
});

test('text: secrets are found and masked', async () => {
  const token = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
  const src = `const t = "${token}";\nconst db = "postgres://admin:s3cretPassw0rd@db.internal:5432/app";\n`;
  const r = await scan('config.js', bytes(src));
  const gh = r.findings.find((f) => f.code === 'secret.github-token');
  assert.equal(gh.severity, 'high');
  assert.ok(!JSON.stringify(r.findings).includes(token));
  assert.ok(!JSON.stringify(r.findings).includes('s3cretPassw0rd'));
  assert.ok(r.findings.some((f) => f.code === 'secret.password-in-a-url'));
});

test('text: placeholders are not reported as secrets', async () => {
  const c = await codes('.env.example', 'DATABASE_URL=postgres://user:password@localhost/db\nAPI_KEY=your-api-key-here\nSECRET=${SECRET}\n');
  assert.deepEqual(c.filter((x) => x.startsWith('secret.')), []);
});

test('text: usernames in paths, with generic names ignored', async () => {
  const f = await get('build.log', 'compiling C:\\Users\\dana.example\\src\\app\\main.c\nsee https://example.com/home/news/ and /home/runner/work/x\n', 'text.user-paths');
  assert.match(f.detail, /"dana\.example"/);
  assert.ok(!f.detail.includes('news') && !f.detail.includes('runner'));
});

test('notebook outputs and .env files', async () => {
  const nb = JSON.stringify({ cells: [{ cell_type: 'code', outputs: [{ output_type: 'stream', text: ['/Users/dana/data/patients.csv'] }] }] });
  const c = await codes('analysis.ipynb', nb);
  assert.ok(c.includes('notebook.outputs') && c.includes('text.user-paths'));
  const env = await codes('.env', 'STRIPE_SECRET_KEY=abcd1234efgh5678\n');
  assert.ok(env.includes('litter.env') && env.includes('secret.assignment'));
});

test('.DS_Store file names are recovered', async () => {
  const rec = (name) => cat([0, 0, 0, name.length], Uint8Array.from([...name].flatMap((ch) => [0, ch.charCodeAt(0)])), 'Ilocblob', new Uint8Array(20));
  const ds = cat([0, 0, 0, 1], 'Bud1', new Uint8Array(24), rec('salary review.xlsx'), rec('resignation draft.docx'));
  const f = await get('.DS_Store', ds, 'litter.ds-store');
  assert.match(f.detail, /salary review\.xlsx/);
  assert.match(f.detail, /resignation draft\.docx/);
});

test('zip archives are scanned recursively', async () => {
  const z = zip({ 'photos/beach.jpg': gpsJpeg(), '__MACOSX/._beach.jpg': 'x', 'project/.git/HEAD': 'ref: refs/heads/main' });
  const r = await scan('bundle.zip', z);
  assert.ok(r.findings.some((f) => f.code === 'image.gps' && f.where === 'photos/beach.jpg'));
  assert.ok(r.findings.some((f) => f.code === 'archive.macosx'));
  assert.ok(r.findings.some((f) => f.code === 'archive.git'));
});

test('binary files: embedded build paths (ASCII and UTF-16)', async () => {
  const ascii = cat(new Uint8Array(40), '/home/dana/project/src/main.rs', [0], new Uint8Array(40));
  assert.ok((await codes('app.bin', ascii)).includes('binary.user-paths'));
  const wide = cat(new Uint8Array(8), Uint8Array.from([...'C:\\Users\\dana\\src\\x.pdb'].flatMap((ch) => [ch.charCodeAt(0), 0])), new Uint8Array(8));
  assert.ok((await codes('app.dll', wide)).includes('binary.user-paths'));
});
