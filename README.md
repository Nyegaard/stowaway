# stowaway

**Find what is hiding in your files before you share them.**

Files carry passengers you never see: the paragraph you deleted with Track Changes on, the "hidden" spreadsheet tab with everyone's salary, the GPS coordinates of your home in a holiday photo, the part of the screenshot you cropped away, your username in a log file, an API key in a config.

`stowaway` reads a file or a folder and tells you, in plain language, what is in there that a recipient could see and you probably can't — and how to remove it.

```
$ npx github:Nyegaard/stowaway offer.docx photos/ q3.xlsx

offer.docx
  HIGH  Tracked changes are still in the document  [docx.tracked-changes]
        1 insertion, 1 deletion by Dana Example, Sam Other. Deleted text the reader
        can restore: "we could go as low as 40k".
        fix: Review → Accept (or Reject) All Changes, then save.
  HIGH  Comments are still in the document  [docx.comments]
        1 comment by Sam Other: "Legal has not approved this".

photos/IMG_0001.jpg
  HIGH  GPS location where the photo was taken  [image.gps]
        55.67610, 12.56830. That is accurate to a few metres — enough to find a home address.

q3.xlsx
  HIGH  Hidden sheets  [xlsx.hidden-sheets]
        1 hidden sheet: "Salaries" (very hidden — not listed in the Unhide dialog).
  HIGH  Pivot table carries a full copy of its source data  [xlsx.pivot-cache]
        4,112 cached source rows are stored with the pivot table — still there even
        if you deleted the sheet the data came from.

3 files scanned · 5 high · 4 medium · 6 low
```

- **Read-only.** It never modifies, uploads or deletes anything. No network access at all.
- **Zero dependencies.** One small Node package (Node 18+). The scanner core also runs in a browser.
- **Honest output.** Secrets it finds are masked in its own report, so the report is safe to paste.
- **For people and for agents.** Human-readable by default, `--json` and exit codes for automation.

## Why this exists

Every one of these has been a real, public incident: law firms and governments leaking deleted text through tracked changes, "redacted" PDFs where the black boxes were just drawn on top, cropped screenshots that still contained the whole screen ("aCropalypse"), salary data in pivot caches, home addresses in photo EXIF.

The tools that exist either *dump* metadata (you have to know what you are looking at), *strip* it (without telling you what was there, and without touching hidden content like sheets or comments), or live inside one application on one platform.

And there is a new reason: **AI agents now publish files on people's behalf** — pushing repos, attaching documents, uploading folders. An agent should be able to check what it is about to make public, deterministically, in a second. `stowaway --json` is that check.

## Install

```sh
npx github:Nyegaard/stowaway <path>           # run without installing
npm install -g github:Nyegaard/stowaway       # or install the `stowaway` command
```

## Usage

```
stowaway <file-or-folder>... [options]

  --json             machine-readable output
  --fail-on <level>  exit 1 when a finding is at least this severe
                     (high | medium | low | never; default: medium)
  --min <level>      hide findings below this level (default: low)
  --all              show everything, including informational notes
  --tracked          in a git repository, scan only files git tracks
                     (what a push would publish)
  --no-git           skip the commit-history identity check
  --include-deps     also scan node_modules, virtualenvs and similar
  --ignore <glob>    skip matching paths (repeatable); a .stowawayignore file
                     in a scanned folder works the same way
  --skip <codes>     drop findings by code or prefix (e.g. --skip text.emails)
  --max-size <MB>    skip files larger than this (default: 200)
  --quiet            print only the summary line
```

Common recipes:

```sh
stowaway report.docx                 # before you attach it
stowaway ~/Desktop/for-client/       # before you zip a folder
stowaway . --tracked                 # before you push a repo public for the first time
stowaway dist/ --fail-on high        # in CI, before deploying a static site
```

## What it looks for

| Where | What |
| --- | --- |
| **Word** (.docx, .odt) | tracked changes and the deleted text, comments, hidden text, author / company / manager, editing time, template and mail-merge paths, people list with account IDs, embedded workbooks behind charts, cropped pictures that still hold the full image, macros, remote templates |
| **Excel** (.xlsx, .ods) | hidden and *very hidden* sheets, hidden/filtered rows and columns, pivot caches (a full copy of source data), database connections and saved passwords, Power Query definitions, external-workbook links and cached values, the folder the file was saved in, comments and commenter account IDs, printer names |
| **PowerPoint** (.pptx) | speaker notes, hidden slides, objects parked off the slide, comments and author lists, cropped pictures |
| **PDF** | author / title / software, earlier versions kept by incremental saves, comments and markup, redaction marks that were never applied, attachments, hidden layers, form values, XMP edit history |
| **Photos** (JPEG, PNG, WebP, TIFF, HEIC) | GPS coordinates, camera owner and serial numbers, face tags with names, embedded thumbnails of the un-cropped original, video hidden inside motion photos, data after the end of the image, AI generation prompts, IPTC/XMP credits |
| **Video** (MP4, MOV) | GPS location, device details |
| **SVG** | absolute file paths from the editor, author, hidden layers |
| **Text, code, logs, notebooks** | private keys and API tokens (AWS, GitHub, Stripe, Slack, Google, OpenAI, Anthropic, npm, PyPI, …), passwords in URLs and config files, home-directory paths that reveal a username, e-mail addresses, internal hostnames and IPs, Jupyter outputs, source maps that embed original source |
| **Binaries** | build paths with usernames baked in by compilers and debuggers |
| **Folders and archives** | `.DS_Store` (lists names of files you did *not* share), Thumbs.db, Office/LibreOffice lock files, Vim swap files, `.env`, key stores, shell histories, crash dumps, `__MACOSX`, an included `.git` directory |
| **Git repositories** | every name and e-mail address in the commit history, tokens in remote URLs, stashes |

Each finding has a stable `code` (shown in brackets), a severity, a plain-language explanation and a concrete fix.

**Severity** — `high`: content or precise personal data you almost certainly did not mean to send (deleted text, hidden sheets, GPS, credentials). `medium`: identity and context (names, usernames, organisation, local paths). `low`: soft metadata (software, timestamps). `info`: notes.

## For AI agents

Add this to your `AGENTS.md` / `CLAUDE.md`:

```markdown
Before publishing, uploading, attaching or pushing files on the user's behalf, run
`npx github:Nyegaard/stowaway <paths> --json` (for a repo about to be pushed:
`stowaway . --tracked --json`). If `ok` is false, show the user the high and medium
findings and ask before proceeding. Never "fix" findings silently by deleting content.
```

JSON output:

```json
{
  "tool": "stowaway", "version": "0.1.0", "scanned": 3, "ok": false,
  "summary": { "high": 1, "medium": 1, "low": 0, "info": 0 },
  "findings": [
    { "file": "q3.xlsx", "severity": "high", "code": "xlsx.hidden-sheets",
      "title": "Hidden sheets", "detail": "1 hidden sheet: \"Salaries\" …", "fix": "Right-click a sheet tab → Unhide …" }
  ]
}
```

## As a library

```js
import { scan } from 'stowaway-scan';            // Node or browser
const { type, findings } = await scan('offer.docx', bytes /* Uint8Array */);
```

## Limits — read these

- **A clean report is not a guarantee.** stowaway knows the common hiding places, not all of them.
- It does **not** detect text hidden under black rectangles in a PDF or image. If you redacted by drawing a box, the text underneath is probably still there. Use a real redaction tool, then check by selecting and copying the page text.
- It does not read the visible content for sensitive material — that is your call.
- Legacy binary Office formats (.doc/.xls/.ppt) get only a basic check. Convert to the modern format and scan again.
- Encrypted files and zip64 archives are not inspected.
- It reports; it does not strip. Removing things safely is format-specific, and the report tells you how.

## Development

```sh
npm test          # node --test; fixtures are generated in code, no binary files in the repo
```

MIT licensed. Issues and pull requests welcome — especially new hiding places, with a minimal sample.
