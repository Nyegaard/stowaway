// Files that should rarely travel with a folder: OS caches, lock files, key stores, histories.
import { latin1, utf8, utf16le, utf16be, u32, startsWith, clip, list, uniq, plural, finding as F } from '../util.js';

const base = (p) => p.replace(/\\/g, '/').split('/').pop();

const BY_NAME = [
  [/^\.env(\.(?!example|sample|template|dist|defaults)[\w.-]+)?$/i, 'high', 'litter.env', 'Environment file',
    'Environment files normally hold live credentials.', 'Share a blanked .env.example instead and keep the real one out of the folder.'],
  [/^(id_(rsa|dsa|ecdsa|ed25519)|.*\.(ppk|p12|pfx|jks|keystore|kdbx)|\.git-credentials|\.netrc|\.pgpass|\.htpasswd|wallet\.dat|\.pypirc)$/i, 'high', 'litter.key-store', 'Private key or credential store',
    'This file type exists to hold secrets.', 'Remove it from what you share. If it has already left your machine, rotate the keys.'],
  [/^(\.(bash|zsh|sh|python|psql|mysql|sqlite|node_repl|irb|lesshst|viminfo)_?history|\.zhistory|ConsoleHost_history\.txt|\.viminfo|\.lesshst)$/i, 'high', 'litter.history', 'Command history',
    'Shell and REPL histories record everything typed, including passwords pasted on the command line.', 'Remove it from what you share.'],
  [/^(Thumbs\.db|ehthumbs\.db)$/i, 'medium', 'litter.thumbs', 'Windows thumbnail cache',
    'Holds small previews of the pictures in this folder — including pictures that have since been deleted.', 'Delete it; it is regenerated automatically.'],
  [/^desktop\.ini$/i, 'info', 'litter.desktop-ini', 'Windows folder settings file', 'Harmless, but a sign the folder was shared as-is.', 'Delete it.'],
  [/^(.*\.(bak|orig|rej|old)|.*~|#.*#)$/i, 'low', 'litter.backup', 'Backup or leftover copy of a file',
    'Editors and merge tools leave earlier versions of a file behind.', 'Delete it unless the recipient needs the older version.'],
  [/^(npm-debug\.log.*|yarn-error\.log|hs_err_pid\d+\.log|core(\.\d+)?|.*\.(dmp|stackdump|hprof))$/i, 'medium', 'litter.crash', 'Crash dump or debug log',
    'Dumps capture process memory and environment variables at the time of the crash.', 'Delete it.'],
];

export function scanLitter(path, b) {
  const out = [];
  const name = base(path);

  for (const [re, sev, code, title, detail, fix] of BY_NAME) {
    if (re.test(name)) { out.push(F(sev, code, title, detail, fix)); break; }
  }

  if (name === '.DS_Store' || (b.length > 8 && startsWith(b, [0, 0, 0, 1, 0x42, 0x75, 0x64, 0x31]))) {
    const files = dsStoreNames(b);
    out.push(F('medium', 'litter.ds-store', 'macOS folder index (.DS_Store)',
      `Lists the names of files in the folder it came from${files.length ? `: ${list(files.map((f) => `"${clip(f, 50)}"`), 6)}` : ''} — including files you did not share.`,
      'Delete it (`find . -name .DS_Store -delete`) and exclude it when zipping.'));
  }
  if (/^~\$/.test(name) && b.length > 2 && b.length < 400) {
    const n = b[0];
    const who = n > 0 && n < 54 ? latin1(b, 1, 1 + n).trim() : '';
    out.push(F('medium', 'litter.office-lock', 'Office lock file',
      `Created while a document was open${who ? `; records the user name "${who}"` : ''}.`, 'Close the document and delete the ~$ file.'));
  }
  if (/^\.~lock\..*#$/.test(name)) {
    const parts = utf8(b).split(',');
    out.push(F('medium', 'litter.libreoffice-lock', 'LibreOffice lock file',
      `Records who had the document open${parts[0] ? `: "${clip(parts[0], 40)}"` : ''}${parts[1] ? ` on ${clip(parts[1], 40)}` : ''}.`, 'Close the document and delete the lock file.'));
  }
  if (startsWith(b, 'b0VIM')) {
    const user = latin1(b, 28, 68).split('\0')[0], host = latin1(b, 68, 108).split('\0')[0], file = latin1(b, 108, 400).split('\0')[0];
    out.push(F('medium', 'litter.vim-swap', 'Vim swap file',
      `Contains unsaved text plus user "${user}" on host "${host}" editing ${clip(file, 80)}.`, 'Delete the .swp file.'));
  }
  if (/^\._/.test(name) && startsWith(b, [0, 5, 0x16, 7])) {
    const urls = uniq(latin1(b).match(/https?:\/\/[\x21-\x7e]{4,200}/g) || []);
    out.push(F(urls.length ? 'medium' : 'low', 'litter.appledouble', 'macOS resource-fork file (._ file)',
      urls.length ? `Carries Finder metadata, including where the original was downloaded from: ${list(urls.map((u) => clip(u, 80)), 2)}.`
        : 'Carries Finder metadata such as tags, comments and download origin.',
      'Delete ._ files (`dot_clean .` on macOS) and zip with `zip -X` or `ditto --norsrc`.'));
  }
  if (startsWith(b, [0x4c, 0, 0, 0, 1, 0x14, 2, 0])) {
    out.push(F('medium', 'litter.shortcut', 'Windows shortcut (.lnk)',
      'Shortcuts embed the full target path, the name of the computer that created them and often its network card address.', 'Share the target file, not the shortcut.'));
  }
  if (startsWith(b, 'SQLite format 3\0')) {
    out.push(F('low', 'data.sqlite', 'SQLite database',
      'Deleted rows usually remain in the file until it is vacuumed, and can be recovered.', 'Run `VACUUM;` before sharing, or export only the tables you mean to share.'));
  }
  return out;
}

const DS_TYPES = new Set(['bool', 'long', 'shor', 'blob', 'type', 'ustr', 'comp', 'dutc']);
function dsStoreNames(b) {
  const names = new Set();
  for (let o = 0; o + 16 < b.length && names.size < 500; o++) {
    const n = u32(b, o, false);
    if (n < 1 || n > 255) continue;
    const idAt = o + 4 + n * 2;
    if (idAt + 8 > b.length) continue;
    if (!DS_TYPES.has(latin1(b, idAt + 4, idAt + 8))) continue;
    if (!/^[A-Za-z0-9 ]{4}$/.test(latin1(b, idAt, idAt + 4))) continue;
    const name = utf16be(b.subarray(o + 4, idAt));
    if (/^[^\0-\x1f]+$/.test(name)) { names.add(name); o = idAt + 7; }
  }
  return [...names];
}

/** Checks on the names inside an archive. */
export function scanArchiveNames(names) {
  const out = [];
  const mac = names.filter((n) => n.startsWith('__MACOSX/') || /(^|\/)\._/.test(n));
  if (mac.length) {
    out.push(F('low', 'archive.macosx', 'macOS metadata folder inside the archive',
      `${plural(mac.length, 'entry', 'entries')} of Finder metadata (__MACOSX, ._ files). They can include download origins and Finder comments.`,
      'Zip with `zip -r -X out.zip folder -x "*.DS_Store" -x "__MACOSX*"`, or use `ditto -c -k --norsrc`.'));
  }
  const abs = names.filter((n) => /^([a-z]:|\/|\\)/i.test(n) || n.includes('../'));
  if (abs.length) {
    out.push(F('medium', 'archive.absolute-paths', 'Archive entries with absolute or parent paths',
      `${list(abs.map((a) => clip(a, 70)), 3)} — reveals the folder layout of the machine it was made on.`, 'Create the archive from inside the folder using relative paths.'));
  }
  const git = names.filter((n) => /(^|\/)\.git\/(HEAD|config)$/.test(n));
  if (git.length) {
    out.push(F('medium', 'archive.git', 'The archive includes a .git folder',
      'The full version history comes along: every past version of every file, plus the names and e-mail addresses of everyone who committed.',
      'Use `git archive -o out.zip HEAD` to export just the current files.'));
  }
  return out;
}

export { utf16le };
