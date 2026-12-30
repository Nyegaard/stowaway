// Files made to keep a scanner busy: thousands of openings that nothing closes, and patterns that
// can be read in very many ways. Anyone can send such a file, so each must be dealt with quickly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker, isMainThread, parentPort } from 'node:worker_threads';
import { scan } from '../src/scan.js';
import { zip, bytes, CT } from './helpers.js';

const LIMIT = 3000; // ms each. They take a tenth of a second or less; before the fix the slowest took minutes
const fill = (s, kB = 60) => s.repeat(Math.ceil((kB * 1024) / s.length));
const latin = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 255);
const tiff = (s) => { const n = s.length; return Uint8Array.from([73, 73, 42, 0, 8, 0, 0, 0, 1, 0, 0x31, 1, 2, 0, n & 255, (n >> 8) & 255, (n >> 16) & 255, 0, 26, 0, 0, 0, 0, 0, 0, 0, ...latin(s)]); };
const cases = [
  ...['a.', 'a-', 'xn--', 'password', '"sources":[', 'a@a.'].flatMap((s) => [['text', 'a.txt', () => fill(s)], ['settings', 'a.json', () => fill(s)]]),
  ['source map', 'a.js.map', () => '"sourcesContent"' + fill('"sources":[')],
  ['picture', 'a.tif', () => tiff(fill('\0') + 'x\0')],
  ['drawing', 'a.svg', () => '<svg>' + fill('<metadata')],
  ['drawing', 'a.svg', () => '<svg><metadata>' + fill('<dc:creator>') + '</metadata>'],
  ...['/Title(', '/Title( ', '/Type/Filespec', 'stream\n'].map((s) => ['pdf', 'a.pdf', () => latin('%PDF-1.4\n' + fill(s))]),
  ...['<w:r ', '<w:vanish/><w:r>', '<w:comment ', '<w:t ', '<property ', '<property name="a">', '<Relationship ', '<dc:creator>'].map((s) => ['docx', 'a.docx', () => zip({ '[Content_Types].xml': CT, 'word/document.xml': fill(s), 'word/comments.xml': fill(s), 'word/_rels/document.xml.rels': fill(s), 'docProps/core.xml': fill(s), 'docProps/custom.xml': fill(s) })]),
  ...['<sheet ', '<definedName ', '<row ', '<webPr ', '<person '].map((s) => ['xlsx', 'a.xlsx', () => zip({ '[Content_Types].xml': CT, 'xl/workbook.xml': fill(s), 'xl/connections.xml': fill(s), 'xl/persons/person.xml': fill(s) })]),
  ...['<p:sld ', '<a:fld ', '<p:grpSp>', '<p:cmAuthor '].map((s) => ['pptx', 'a.pptx', () => zip({ '[Content_Types].xml': CT, 'ppt/presentation.xml': fill(s), 'ppt/slides/slide1.xml': fill(s), 'ppt/notesSlides/notesSlide1.xml': fill(s), 'ppt/commentAuthors.xml': fill(s) })]),
  ...['<style:style style:name="a" ', '<style:style ', '<text:deletion>', '<office:annotation>', '<text:tracked-changes'].map((s) => ['odt', 'a.odt', () => zip({ mimetype: 'application/vnd.oasis.opendocument.text', 'content.xml': fill(s), 'styles.xml': fill(s), 'meta.xml': fill(s) })]),
];

if (!isMainThread) {
  parentPort.on('message', async (i) => { await scan(cases[i][1], bytes(cases[i][2]())); parentPort.postMessage(i); });
} else {
  test('files made to be slow are read quickly', async (t) => {
    const worker = new Worker(new URL(import.meta.url));
    t.after(() => worker.terminate());
    for (let i = 0; i < cases.length; i++) {
      const ok = await new Promise((done, fail) => {
        const timer = setTimeout(() => done(false), LIMIT + (i ? 0 : 5000));
        worker.once('message', () => { clearTimeout(timer); done(true); });
        worker.once('error', fail);
        worker.postMessage(i);
      });
      worker.removeAllListeners('error');
      assert.ok(ok, `${cases[i][0]}, case ${i}: ${cases[i][2].toString().slice(0, 60)} took more than ${LIMIT} ms`);
    }
  });

  test('a ">" inside an attribute does not end the tag', async () => {
    const f = (await scan('a.xlsx', bytes(zip({ '[Content_Types].xml': CT, 'xl/workbook.xml': '<workbook><sheets><sheet name="A > B" sheetId="1" state="hidden"/></sheets></workbook>' })))).findings;
    assert.match(f.find((x) => x.code === 'xlsx.hidden-sheets').detail, /"A > B"/);
  });
}
