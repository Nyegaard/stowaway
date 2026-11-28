#!/usr/bin/env node
// stowaway — find what is hiding in your files before you share them.
import { readFile, readdir, stat } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import { scan, summarize, sevRank, SEVERITIES, VERSION } from './scan.js';
import { finding as F, list, uniq, plural, clip } from './util.js';

const HELP = `stowaway ${VERSION} — find what is hiding in your files before you share them

Usage
  stowaway <file-or-folder>...  [options]

Options
  --json             machine-readable output
  --fail-on <level>  exit with status 1 when a finding is at least this severe
                     (high | medium | low | never; default: medium)
  --min <level>      hide findings below this level (default: low)
  --all              show everything, including informational notes
  --tracked          in a git repository, scan only files git tracks
                     (what a push would publish)
  --no-git           skip the commit-history identity check
  --include-deps     also scan node_modules, virtualenvs and similar
  --ignore <glob>    skip matching paths (repeatable); a .stowawayignore file
                     in a scanned folder works the same way, one glob per line
  --skip <codes>     drop findings by code or code prefix, comma-separated
                     (e.g. --skip text.emails,office.app)
  --max-size <MB>    skip files larger than this (default: 200)
  --quiet            print only the summary line
  -h, --help         show this help
  -v, --version      show the version

stowaway only reads. It never changes, uploads or deletes anything.
Exit status: 0 clean · 1 findings at or above --fail-on · 2 usage or read error`;

const SKIP_DIRS = new Set(['node_modules', '.venv', 'venv', '__pycache__', '.tox', '.mypy_cache', '.pytest_cache', 'site-packages', '.gradle', '.cargo']);

function parseArgs(argv) {
  const o = { paths: [], failOn: 'medium', min: 'low', maxSize: 200, git: true, ignore: [], skip: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i] ?? die(`missing value for ${a}`);
    if (a === '-h' || a === '--help') { console.log(HELP); process.exit(0); }
    else if (a === '-v' || a === '--version') { console.log(VERSION); process.exit(0); }
    else if (a === '--json') o.json = true;
    else if (a === '--all') o.min = 'info';
    else if (a === '--quiet') o.quiet = true;
    else if (a === '--tracked') o.tracked = true;
    else if (a === '--no-git') o.git = false;
    else if (a === '--include-deps') o.deps = true;
    else if (a === '--ignore') o.ignore.push(next());
    else if (a === '--skip') o.skip.push(...next().split(',').map((x) => x.trim()).filter(Boolean));
    else if (a === '--fail-on') o.failOn = next();
    else if (a === '--min') o.min = next();
    else if (a === '--max-size') o.maxSize = Number(next());
    else if (a.startsWith('-') && a !== '-') die(`unknown option ${a}`);
    else o.paths.push(a);
  }
  if (!o.paths.length) { console.log(HELP); process.exit(2); }
  if (o.failOn !== 'never' && !SEVERITIES.includes(o.failOn)) die(`--fail-on must be one of: ${SEVERITIES.join(', ')}, never`);
  if (!SEVERITIES.includes(o.min)) die(`--min must be one of: ${SEVERITIES.join(', ')}`);
  return o;
}
function die(msg) { console.error(`stowaway: ${msg}`); process.exit(2); }

/** Gitignore-flavoured globs: `*` within a segment, `**` across, no slash = match any basename. */
function globToRe(glob) {
  let g = glob.trim().replace(/\\/g, '/');
  const dirOnly = g.endsWith('/');
  if (dirOnly) g = g.slice(0, -1);
  const anchored = g.includes('/');
  if (g.startsWith('/')) g = g.slice(1);
  const body = g
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\/?/g, '\u0001')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\u0001/g, '.*');
  return new RegExp(`${anchored ? '^' : '(?:^|/)'}${body}${dirOnly ? '/' : '(?:/|$)'}`);
}

function git(cwd, args) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256 * 1024 * 1024 });
  } catch { return null; }
}

async function* walk(dir, opts, notes) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === '.git') { notes.gitDirs.push(dir); continue; }
      if (!opts.deps && SKIP_DIRS.has(e.name)) { notes.skippedDirs.add(e.name); continue; }
      yield* walk(p, opts, notes);
    } else if (e.isFile()) yield p;
  }
}

function gitFindings(repo) {
  const out = [];
  const log = git(repo, ['log', '--all', '--format=%an <%ae>%n%cn <%ce>']);
  if (log) {
    const ids = uniq(log.split('\n').map((l) => l.trim())).filter((l) => !/noreply\.github\.com>|^GitHub <noreply@github\.com>$/.test(l));
    const commits = (git(repo, ['rev-list', '--all', '--count']) || '').trim();
    if (ids.length) {
      out.push(F('medium', 'git.identities', 'Names and e-mail addresses in the commit history',
        `${plural(ids.length, 'identity', 'identities')} across ${commits || '?'} commits: ${list(ids, 4)}. Publishing the repository publishes these, permanently.`,
        'Before the first push: set a noreply address (`git config user.email ID+name@users.noreply.github.com`) and rewrite with git-filter-repo --mailmap. After a push it cannot be fully undone.'));
    }
  }
  const remotes = git(repo, ['config', '--get-regexp', '^remote\\..*\\.url$']) || '';
  const cred = remotes.match(/\/\/[^/\s:@]+:[^/\s@]+@/);
  if (cred) {
    out.push(F('high', 'git.remote-credentials', 'A git remote URL contains a password or token',
      'The token is stored in .git/config and travels with any copy of the folder.',
      'Set the URL without credentials (`git remote set-url origin https://…`) and revoke the token.'));
  }
  const stash = (git(repo, ['stash', 'list']) || '').trim();
  if (stash) {
    out.push(F('low', 'git.stash', 'Stashed changes', `${plural(stash.split('\n').length, 'stash', 'stashes')} — not pushed, but included if you zip or copy the folder.`, '`git stash drop` what you do not need.'));
  }
  return out;
}

const COLORS = { high: '\x1b[1;31m', medium: '\x1b[33m', low: '\x1b[36m', info: '\x1b[2m' };
const LABEL = { high: 'HIGH', medium: 'MED ', low: 'LOW ', info: 'INFO' };

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const color = !o.json && process.stdout.isTTY && !process.env.NO_COLOR;
  const c = (code, s) => (color ? `${code}${s}\x1b[0m` : s);
  const notes = { gitDirs: [], skippedDirs: new Set(), skippedLarge: [] };
  const files = [];
  const results = [];

  for (const raw of o.paths) {
    const p = resolve(raw);
    let st;
    try { st = await stat(p); } catch { die(`cannot read ${raw}`); }
    if (!st.isDirectory()) { files.push({ path: p, label: raw }); continue; }
    if (o.tracked) {
      const ls = git(p, ['ls-files', '-z']);
      if (ls === null) die(`--tracked: ${raw} is not a git repository`);
      for (const f of ls.split('\0').filter(Boolean)) files.push({ path: join(p, f), label: f });
      notes.gitDirs.push(p);
    } else {
      for await (const f of walk(p, o, notes)) files.push({ path: f, label: relative(p, f).split(sep).join('/') || f });
      try { await stat(join(p, '.git')); if (!notes.gitDirs.includes(p)) notes.gitDirs.push(p); } catch { /* not a repo */ }
    }
  }

  for (const raw of o.paths) {
    try {
      const lines = (await readFile(join(resolve(raw), '.stowawayignore'), 'utf8')).split(/\r?\n/);
      o.ignore.push(...lines.map((l) => l.trim()).filter((l) => l && !l.startsWith('#')));
    } catch { /* no ignore file */ }
  }
  const ignore = o.ignore.map(globToRe);
  const skipped = (code) => o.skip.some((s) => code === s || code.startsWith(s.endsWith('.') ? s : s + '.'));

  let scanned = 0;
  for (const f of files) {
    if (ignore.some((re) => re.test(f.label.replace(/\\/g, '/')))) continue;
    let st;
    try { st = await stat(f.path); } catch { continue; }
    if (!st.isFile()) continue;
    if (st.size > o.maxSize * 1024 * 1024) { notes.skippedLarge.push(f.label); continue; }
    let bytes;
    try { bytes = await readFile(f.path); } catch { continue; }
    const r = await scan(f.label, new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    scanned++;
    const kept = r.findings.filter((x) => !skipped(x.code));
    if (kept.length) results.push({ file: f.label, type: r.type, findings: kept });
  }

  for (const repo of uniq(notes.gitDirs)) {
    const fs = [];
    if (!o.tracked) {
      fs.push(F('medium', 'git.folder', 'This folder contains a .git directory',
        'Copying or zipping the folder shares its whole history: every earlier version of every file, including deleted ones.',
        'Share an export instead: `git archive -o project.zip HEAD`. (Pushing to a git host is fine — that is what the history is for.)'));
    }
    if (o.git) fs.push(...gitFindings(repo).filter((x) => !skipped(x.code)));
    if (fs.length) results.push({ file: relative(process.cwd(), join(repo, '.git')) || '.git', type: 'git', findings: fs });
  }

  const minRank = sevRank(o.min);
  const shown = results
    .map((r) => ({ ...r, findings: r.findings.filter((f) => sevRank(f.severity) >= minRank) }))
    .filter((r) => r.findings.length);
  const counts = summarize(results);
  const failRank = o.failOn === 'never' ? 99 : sevRank(o.failOn);
  const failed = results.some((r) => r.findings.some((f) => sevRank(f.severity) >= failRank));

  if (o.json) {
    console.log(JSON.stringify({
      tool: 'stowaway', version: VERSION, scanned, summary: counts, ok: !failed,
      findings: shown.flatMap((r) => r.findings.map((f) => ({ file: r.file, ...f }))),
      skipped: { largeFiles: notes.skippedLarge, directories: [...notes.skippedDirs] },
    }, null, 2));
  } else {
    if (!o.quiet) {
      for (const r of shown) {
        console.log(c('\x1b[1m', r.file));
        for (const f of r.findings) {
          console.log(`  ${c(COLORS[f.severity], LABEL[f.severity])}  ${f.title}  ${c('\x1b[2m', `[${f.code}]`)}`);
          if (f.where) console.log(c('\x1b[2m', `        in ${clip(f.where, 110)}`));
          if (f.detail) console.log(wrap(f.detail, '        '));
          if (f.fix) console.log(wrap(`fix: ${f.fix}`, '        ', color ? '\x1b[32m' : ''));
        }
        console.log('');
      }
    }
    const parts = ['high', 'medium', 'low'].filter((s) => counts[s]).map((s) => c(COLORS[s], `${counts[s]} ${s}`));
    const hiddenInfo = counts.info && minRank > 0 ? ` (+${counts.info} informational, --all to show)` : '';
    console.log(`${plural(scanned, 'file')} scanned · ${parts.length ? parts.join(' · ') : c('\x1b[32m', 'nothing found')}${hiddenInfo}`);
    if (notes.skippedDirs.size) console.log(c('\x1b[2m', `skipped folders: ${[...notes.skippedDirs].join(', ')} (--include-deps to scan)`));
    if (notes.skippedLarge.length) console.log(c('\x1b[2m', `skipped ${plural(notes.skippedLarge.length, 'file')} over ${o.maxSize} MB`));
  }
  process.exit(failed ? 1 : 0);
}

function wrap(text, indent, colorCode = '') {
  const width = Math.max(40, Math.min(process.stdout.columns || 100, 120) - indent.length);
  const lines = [];
  let line = '';
  for (const word of text.split(/\s+/)) {
    if (line && (line + ' ' + word).length > width) { lines.push(line); line = word; }
    else line = line ? line + ' ' + word : word;
  }
  if (line) lines.push(line);
  return lines.map((l) => indent + (colorCode ? `${colorCode}${l}\x1b[0m` : l)).join('\n');
}

main().catch((e) => { console.error(`stowaway: ${e?.stack || e}`); process.exit(2); });
