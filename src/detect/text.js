// Text-like files: credentials, personal paths, e-mail addresses, notebooks, source maps.
import { pairs, clip, list, uniq, plural, mask, humanSize, latin1, finding as F } from '../util.js';

const SECRETS = [
  ['Private key', /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/g],
  ['AWS access key ID', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})\b/g],
  ['Slack token', /\bxox[baprs]-[A-Za-z0-9-]{10,}/g],
  ['Stripe live key', /\b[sr]k_live_[A-Za-z0-9]{16,}/g],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ['Anthropic API key', /\bsk-ant-[A-Za-z0-9_-]{20,}/g],
  ['OpenAI API key', /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/g],
  ['npm token', /\bnpm_[A-Za-z0-9]{36}\b/g],
  ['PyPI token', /\bpypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{40,}/g],
  ['Hugging Face token', /\bhf_[A-Za-z0-9]{30,}\b/g],
  ['SendGrid key', /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g],
  ['Password in a URL', /\b[a-z][a-z0-9+.-]{1,15}:\/\/[^\s/:@'"<>]{1,64}:([^\s/:@'"<>]{3,64})@[A-Za-z0-9.-]+/g],
];
const PLACEHOLDER = /^(?:pass(?:word)?|pwd|secret|token|user(?:name)?|xxx+|\*+|\.{3,}|change[-_]?me|example[\w-]*|(?:your|my|some|insert|replace|put)[-_][\w-]*|your\w*|<[^>]*>|\$\{?[\w.]*\}?|%\w+%|\{\{.*\}\}|null|none|true|false|undefined|redacted)$/i;
const CONFIG_FILE = /(?:^|[\\/])\.env(?:\.[\w.-]+)?$|\.(?:ini|cfg|conf|config|toml|ya?ml|properties|json|tfvars|npmrc|pypirc)$/i;
const ASSIGN = /(?:^|[\s"'{,;])([\w.-]{0,100}(?:password|passwd|secret|api[_-]?key|access[_-]?key|auth[_-]?token|private[_-]?key|client[_-]?secret)[\w.-]{0,100})["']?\s*[:=]\s*["']?([^\s"',;#]{8,})/gim;

const GENERIC_USERS = new Set(['public', 'default', 'shared', 'all users', 'user', 'username', 'name', 'me', 'you', 'yourname', 'your_name', 'your-name', 'administrator', 'admin', 'root', 'ubuntu', 'ec2-user', 'vagrant', 'node', 'vscode', 'codespace', 'circleci', 'travis', 'runner', 'runneradmin', 'builder', 'build', 'jenkins', 'git', 'www-data', 'app', 'docker', 'example', 'john', 'jane', 'johndoe', 'jdoe', 'foo', 'bar', 'test', 'dev', 'developer', 'linuxbrew', 'someone', 'somebody', 'x', 'xxx', 'me', 'usr', 'guest', 'pi', 'alice', 'bob']);
const WIN_PATH = /\b[A-Za-z]:[\\/]+(?:Users|Documents and Settings)[\\/]+([^\\/:*?"<>|\r\n\t]{1,64}?)[\\/]/g;
const NIX_PATH = /(?<![\w.\-])\/(?:home|Users)\/([^/\s"'<>:\\]{1,64})\//g;
const EMAIL = /\b[A-Za-z0-9][A-Za-z0-9._%+-]{0,63}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.([A-Za-z]{2,24})\b/g;
const NOT_TLD = new Set(['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'css', 'js', 'ts', 'json', 'md', 'html', 'py', 'rb', 'go', 'rs', 'git', 'lock', 'service', 'local', 'internal']);
const BORING_MAIL = /(^|[.@])(example\.(com|org|net)|users\.noreply\.github\.com|localhost|domain\.com|email\.com|test\.com|sentry\.io)$|^(noreply|no-reply|git|user|name|you|me|email|someone|username|your\.?name|actions|dependabot)@/i;
const PRIVATE_HOST = /\b(?:(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}|[a-z0-9][a-z0-9-]{0,62}(?:\.[a-z0-9-]{1,63}){0,8}\.(?:internal|corp|intranet|lan))\b(?![-\w])/gi;

export function personalPaths(s) {
  const users = new Map();
  let sample = '';
  for (const re of [WIN_PATH, NIX_PATH]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(s))) {
      const u = m[1].trim();
      if (!u || GENERIC_USERS.has(u.toLowerCase()) || /^[$%<{[*]|[>}\]]$|^\.+$/.test(u)) continue;
      users.set(u, (users.get(u) || 0) + 1);
      sample ||= s.slice(m.index, Math.min(s.length, m.index + 100)).split(/[\r\n"'<>|\0]/)[0];
    }
  }
  return { users, sample };
}

export function scanText(name, s) {
  const out = [];

  // --- credentials
  for (const [label, re] of SECRETS) {
    re.lastIndex = 0;
    const hits = [];
    let m;
    while ((m = re.exec(s)) && hits.length < 50) {
      const val = m[1] ?? m[0];
      if (label === 'Password in a URL' && (PLACEHOLDER.test(val) || /^\/\//.test(val))) continue;
      hits.push({ val, line: lineOf(s, m.index) });
    }
    if (!hits.length) continue;
    const isKey = label === 'Private key';
    out.push(F('high', `secret.${label.toLowerCase().replace(/[^a-z]+/g, '-')}`, `${label} in the file`,
      `${plural(hits.length, 'occurrence')}, first at line ${hits[0].line}${isKey ? '' : `: ${mask(hits[0].val)}`}. Once shared, treat it as compromised.`,
      'Remove it from the file AND revoke/rotate the credential. If it was ever committed, it is still in git history.'));
  }
  if (CONFIG_FILE.test(name) && !/\.(example|sample|template|dist|defaults)\b|package(-lock)?\.json$|tsconfig/i.test(name)) {
    ASSIGN.lastIndex = 0;
    const hits = [];
    let m;
    while ((m = ASSIGN.exec(s)) && hits.length < 50) {
      if (PLACEHOLDER.test(m[2]) || /^(process\.env|os\.environ|env\(|\$\(|secrets\.)/i.test(m[2]) || /^(.)\1+$/.test(m[2])) continue;
      hits.push({ key: m[1], val: m[2], line: lineOf(s, m.index) });
    }
    if (hits.length && !out.some((f) => f.code.startsWith('secret.'))) {
      out.push(F('high', 'secret.assignment', 'Looks like saved passwords or keys',
        `${plural(hits.length, 'setting')} such as ${list(hits.map((h) => `${h.key} = ${mask(h.val)} (line ${h.line})`), 3)}.`,
        'Share a template with the values blanked out (e.g. .env.example) and rotate anything that was exposed.'));
    }
  }

  // --- who and where
  const { users, sample } = personalPaths(s);
  if (users.size) {
    const total = [...users.values()].reduce((a, b) => a + b, 0);
    out.push(F('medium', 'text.user-paths', 'File paths that reveal a username',
      `${plural(total, 'path')} under the home folder of ${list([...users.keys()].map((u) => `"${u}"`))}, e.g. ${clip(sample, 90)}`,
      'Replace absolute paths with relative ones, or clear the output/log that contains them.'));
  }
  EMAIL.lastIndex = 0;
  const mails = [];
  let m;
  while ((m = EMAIL.exec(s)) && mails.length < 2000) {
    if (NOT_TLD.has(m[1].toLowerCase()) || BORING_MAIL.test(m[0])) continue;
    mails.push(m[0].toLowerCase());
  }
  if (mails.length) {
    const u = uniq(mails);
    out.push(F('low', 'text.emails', 'E-mail addresses', `${plural(u.length, 'address', 'addresses')}: ${list(u, 4)}.`,
      'Check each one is meant to be public.'));
  }
  const hosts = uniq((s.match(PRIVATE_HOST) || []).map((h) => h.toLowerCase()).filter((h) => !/^(10\.0\.0\.[01]|192\.168\.[01]\.1)$/.test(h)));
  if (hosts.length) {
    out.push(F('low', 'text.internal-hosts', 'Internal network addresses', `${list(hosts, 5)} — private IP ranges and internal hostnames describe a network outsiders should not need to know.`,
      'Replace with placeholders if the file is going outside the organisation.'));
  }

  // --- structured text formats
  if (/\.ipynb$/i.test(name)) notebook(s, out);
  if (/\.map$/i.test(name) && s.includes('"sourcesContent"')) {
    const n = (pairs(s, /"sources"\s*:\s*\[/g, ']').next().value?.inner ?? '').split(',').filter(Boolean).length;
    out.push(F('medium', 'web.source-map', 'Source map with the original source code',
      `This source map embeds the full, un-minified source of ${n ? plural(n, 'file') : 'your files'} (comments included).`,
      'Do not deploy .map files publicly unless you intend to publish the source; or build with sourcesContent disabled.'));
  }
  return out;
}

function notebook(s, out) {
  let nb;
  try { nb = JSON.parse(s); } catch { return; }
  const cells = nb.cells || [];
  let withOut = 0, bytes = 0, errors = 0;
  for (const c of cells) {
    if (!c.outputs?.length) continue;
    withOut++;
    bytes += JSON.stringify(c.outputs).length;
    errors += c.outputs.filter((o) => o.output_type === 'error').length;
  }
  if (withOut) {
    out.push(F('medium', 'notebook.outputs', 'Notebook saved with its outputs',
      `${plural(withOut, 'cell')} with stored output (${humanSize(bytes)})${errors ? `, including ${plural(errors, 'error traceback')}` : ''}. Outputs keep whatever was printed: data rows, file paths, images, tokens echoed by mistake.`,
      '`jupyter nbconvert --clear-output --inplace notebook.ipynb`, or Kernel → Restart & Clear Output before saving.'));
  }
}

function lineOf(s, idx) {
  let n = 1;
  for (let i = s.indexOf('\n'); i >= 0 && i < idx; i = s.indexOf('\n', i + 1)) n++;
  return n;
}

/** Any binary: compilers, PDB files, .pyc, shortcuts and old Office formats embed absolute paths. */
export function scanBinaryPaths(b) {
  const out = [];
  const cap = Math.min(b.length, 32 * 1024 * 1024);
  const s = latin1(b, 0, cap);
  const a = personalPaths(s);
  const w = s.includes('U\0s\0e\0r\0s\0') || s.includes('h\0o\0m\0e\0') ? personalPaths(s.replace(/\0/g, '')) : { users: new Map(), sample: '' };
  const users = new Map([...a.users, ...w.users]);
  if (users.size) {
    out.push(F('medium', 'binary.user-paths', 'File paths with a username embedded in a binary file',
      `Found paths under the home folder of ${list([...users.keys()].map((u) => `"${u}"`))}, e.g. ${clip(a.sample || w.sample, 90)}. Compilers, debuggers and old Office formats bake absolute paths into their output.`,
      'Build with path remapping (e.g. -ffile-prefix-map, --remap-path-prefix, -trimpath), strip debug info, or build in a neutral directory.'));
  }
  return out;
}
