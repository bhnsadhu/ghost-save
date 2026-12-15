# <img src="public/app/logo.png" width="44" height="44" align="center" alt=""> GhostSave

**Recover code you never committed, even if you install GhostSave after the mistake.**

**[Watch the 24-second recovery](https://ghostsave.bhanusadhu.com/#demo)** · [Try it with sample files](https://ghostsave.bhanusadhu.com/app/) · [Why I built it](https://ghostsave.bhanusadhu.com/#story)

![In a project with zero commits, GhostSave finds a lost shipping rule in Git and VS Code and saves a separate copy matching all 399 original bytes](docs/screenshots/recovery.gif)

Run this from the root of a project you trust, with Git and Node.js 22.14 or newer.

```bash
npx github:bhnsadhu/ghost-save
```

For a disposable local project, use `npx github:bhnsadhu/ghost-save demo`. The first run downloads the tool from GitHub. The scanner runs locally.

## The problem

You staged an invoice calculator, simplified it for a test and staged it again. Now the shipping calculation is gone. There’s no commit to check out. Git may still have the bytes under an unfamiliar object ID, and VS Code may have saved a version under the original name.

**Success means finding the right copy and saving it without changing the project.** If neither tool retained the work, GhostSave can’t reconstruct it.

## How it works

1. **Scan one project.** Ghost opens a local viewer and checks staged changes, stashes, unreachable Git objects and VS Code Local History. Scan details shows which checks finished and which had gaps.
2. **Search for something you remember.** In the [sample project](https://ghostsave.bhanusadhu.com/app/), try `shipping`. One match has a filename. Git kept another without a name or date.
3. **Check the evidence.** Open File details for the source and SHA-256. Changes compares the current file with the saved version when both are available. File shows the recovered text.
4. **Save a copy.** The local viewer writes a new `ghostsave-` folder in Downloads, falling back to your home folder. It verifies the bytes and displays the saved path. Press Ctrl+C to end the session.

Try `launchDiscount` next. That function was deleted before any source captured it. The same scan that found the shipping calculation returns zero matches for this one.

![A scan of the disposable corner-store project with no matches for launchDiscount](docs/screenshots/no-snapshot.png)

## Product decisions

| Decision | Trade-off |
| --- | --- |
| Read existing history on demand | You can install after a loss. The odds depend on what your tools kept and when they clean up. |
| Keep missing names and times explicit | A loose blob can be harder to identify. A guessed path or timestamp could send you to the wrong version. |
| Make session history opt-in | Some recoverable writes stay hidden by default. The scanner only opens session logs when requested. |
| Export into a fresh folder | Moving the right file back is a manual step. You can inspect it before changing newer work. |
| Share a runnable example | Anyone can repeat the experiment. A controlled case tells us little about recovery rates in other projects. |

## Architecture

```mermaid
flowchart TD
  subgraph sources["Local sources"]
    direction LR
    g["Git objects"] ~~~ v["VS Code history"] ~~~ s["Optional sessions"]
  end
  subgraph scan["In memory"]
    direction LR
    p["Filter"] --> d["Deduplicate"] --> c["Compare with disk"]
  end
  subgraph review["Local viewer"]
    direction LR
    f["Search"] --> r["Preview"] --> e["Export and verify"]
  end
  sources --> scan --> review
```

The [CLI](bin/ghost-save.js) starts a [loopback server](src/server.js) on a random port. It checks the host, request origin and a per-run token before serving scan data. Keep the terminal link private. The server shuts down after 30 minutes without API activity.

The public site serves static files. Its [sample](public/app/sample.json) comes from the same scanner running on a [disposable repository](src/demo.js). The demo has no access to your projects.

## Hard problems

**Finding a version with no filename.** The demo starts with **0 commits**. Looking for `invoice.js` by name alone misses Git’s earlier blob. The [Git reader](src/git.js) handles both dangling and unreachable objects, then [content search](src/scan.js) finds **2 matches** for `shipping`, including the named editor copy.

**Keeping preview and export in sync.** Delaying a Git preview while switching to VS Code once left **0 selected rows** and an exportable Git file. The [viewer](public/app/app.js) now discards stale responses. Replaying that sequence on desktop and mobile left **1 selected row** matching the displayed invoice in both cases.

**Keeping file bytes intact.** A preview can be shortened and line endings can vary. The [exporter](src/export.js) writes the original buffer, reads it back and compares SHA-256 before reporting success. [Tests](test/export.test.js) exercise concurrent exports, duplicate names, linked directories and hash mismatches.

## Results

The [demo test](test/demo.test.js) builds a real Git repository and synthetic editor and session histories. These are the expected results from one run.

| Check | Result | What it establishes |
| --- | --- | --- |
| Replaced staged invoice | **399 bytes** match the editor copy | Different sources can retain the same code. |
| Visible versions | **5** across three sources | Two invoice snapshots, a Git blob, a cart and a receipt survive. |
| Current staged file | **1** unchanged version hidden | The viewer excludes a byte-for-byte match with the working file. |
| Never-captured draft | **0** matches | The demo distinguishes a missing copy from a successful recovery. |

**[42 tests passed](https://github.com/bhnsadhu/ghost-save/actions/workflows/test.yml)** on macOS, Windows and Linux with Node.js 24, plus Linux and macOS with Node.js 22.14. The [CLI test](test/cli.test.js) verifies the exported invoice against its SHA-256. The [sample test](test/sample.test.js) checks every web download against the local bytes.

**12 browser exports** matched the expected hashes in desktop and mobile Chrome layouts. Each run saved all five versions and repeated one export. A separate Git-only installation check left the working tree, index and object files unchanged.

The browser checks ran on macOS with disposable files. There’s no measured recovery rate for real incidents.

## How it was built

1. **Compare and copy.** Started with local histories, a bounded line diff and tests for keeping exports separate.
2. **Reproduce the loss.** Staged two revisions in an empty repository and checked the older bytes against an independent snapshot.
3. **Connect the viewer.** Added search, preview and verified export behind a private local link.
4. **Test the full interaction.** Reproduced the delayed-preview bug, fixed selection and checked repeated saves at phone and desktop widths.
5. **Publish the example.** Generated static sample data and added a test that detects drift from a new scan.

## Tech stack

| Layer | Implementation |
| --- | --- |
| Scanner | Node.js built-ins and the local Git executable |
| Viewer | HTML, CSS and browser JavaScript |
| Storage | In-memory scan results and explicitly exported files |
| Verification | Node test runner, disposable Git repositories and SHA-256 |
| Demo | Static assets on Vercel |

## Run it locally

```bash
# Inspect the source and run the tests without installing dependencies
git clone https://github.com/bhnsadhu/ghost-save.git
cd ghost-save
npm test

# Open the disposable demo, then press Ctrl+C to stop
npm run demo

# Run a real scan with an existing output folder outside the project
node bin/ghost-save.js /path/to/project --output /path/to/exports

# List Git candidates as metadata without opening the viewer
node bin/ghost-save.js /path/to/project --git-only --json

# Rebuild the website sample from synthetic data
node scripts/sample.js
```

Use `--no-open` to launch the viewer manually. Add `--sessions` to include full writes with matching success records in supported project logs. Unconfirmed edits and partial writes are excluded. No environment variables are required. The site deploys the `public/` directory with [Vercel](vercel.json).

## Project structure

```text
bin/ghost-save.js    CLI options and viewer lifecycle
src/git.js           Git index, stash and object readers
src/history.js       Editor snapshots and confirmed session writes
src/policy.js        Path, file type and credential checks
src/scan.js          Grouping, comparisons, search and previews
src/diff.js          Bounded line comparison
src/export.js        Private folders and integrity checks
src/server.js        Local viewer API
src/demo.js          Disposable project and synthetic histories
public/app/          Shared viewer and web sample
test/                Unit and integration tests
```

## What’s next

- **Coverage.** Only retained UTF-8 text up to 2 MiB per file is eligible. The [scanner](src/scan.js) caps candidates at 500 or 48 MiB and checks up to 20 recent stashes. Review Scan details before treating an empty result as conclusive.
- **Privacy.** Common secret paths and credential patterns are filtered. Other sensitive text can remain, especially in unnamed objects. Inspect recovered files before sharing or running them.
- **Validation.** Next, test the full browser flow on Linux and Windows and measure how often first-time users recover the right version without help.

[Try the sample](https://ghostsave.bhanusadhu.com/app/) · [Report a problem with disposable files](.github/ISSUE_TEMPLATE/recovery.md)
