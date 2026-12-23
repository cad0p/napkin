# napkin

📜 Knowledge system for agents. Local-first, file-based, progressively disclosed.

Every great idea started on a napkin.

```bash
# pnpm
pnpm add -g @cad0p/napkin

# npm
npm install -g @cad0p/napkin
```

Requires Node.js 22.16 or later.

**22.16 is a hard floor for the search index** (the FTS5 engine, the
default): Node 22.13–22.15 ship SQLite builds without the FTS5 module. Those
versions, and a host that reports no FTS5, keep the scan engine described
below with one warning per process — napkin still works, it is only slower.
npm prints `EBADENGINE` on them, and `engine-strict` refuses the install.

A search queries an SQLite FTS5 index (`.napkin/cache/search-v3/`) that
napkin builds once and keeps fresh incrementally — the default since #96
step 3. A query reads the index instead of every note, so on a 48,487-note
vault it took a **median 40 ms** (an unedited vault, inside the freshness
window) instead of 1,986 ms, and it is ranked by the notes that really contain
the words. Outside the window the freshness walk still stats the vault
(0.4 s on 28.7k notes, ~2 s at 48.5k under load), which is why a long-lived
host passes `searchFreshnessMs`.

On a host without FTS5 napkin falls back to the scan engine: an index of
filenames with [MiniSearch](https://github.com/lucaong/minisearch) (BM25) plus
a per-query substring scan of every note, ranked by a composite of basename
BM25, content term frequency, an unnormalized backlink count, and recency
(`search.engine: "scan"` selects it outright). That index is cached with
incremental invalidation (`.napkin/search-cache.json`) and holds metadata
only — note text is read per query and never retained, so a large vault does
not pin its contents in every process; repeat searches stay fast. The cache is
a full snapshot, re-written atomically (temp file + rename) after a change is
detected — at most once every 30 s per process.

The package ships a compiled `dist/` (JS + `.d.ts` + source maps) built by the
`prepare` script — no jiti runtime; the CLI and the SDK both run on plain Node.

Vault content can be excluded with a `.napkinignore` file at the vault root
(gitignore-style patterns), by respecting the vault-root `.gitignore`, and via
a dotfiles rule (all on by default, tunable under the `ignore` config section)
— see [docs/configuration.md](docs/configuration.md). Ignored files are hidden
from enumeration and basename resolution, but `napkin read <exact-path>` still
works.

---

## Quick Start

```bash
# Initialize a vault (the first vault on the machine also becomes the
# default — napkin writes ~/.config/napkin/config.json so commands work
# from any directory)
napkin init --template coding

# See what's in it
napkin overview

# Search for something
napkin search "authentication"

# Read a file
napkin read "Architecture"

# Update the CLI
napkin update

# Write
napkin create "Decision" --template Decision
napkin append "Decision" "We chose Postgres."
napkin daily append "- [ ] Review PR"
```

---

## SDK

napkin is also a library. No CLI, no stdout - just data. The SDK entry point
resolves to the compiled `dist/index.js` with types from `dist/index.d.ts`:

```typescript
import { Napkin, VaultNotFoundError } from "@cad0p/napkin";

// Resolves the vault at or above the path (or the global vault from
// ~/.config/napkin/config.json). Throws VaultNotFoundError when there is
// no vault — it never silently creates one. Use Napkin.scaffold() first.
const n = new Napkin("/path/to/project");

// Progressive disclosure
const overview = n.overview();
const results = n.search("authentication");
const file = n.read("Architecture");

// Write
n.create({ name: "New Note", content: "# Hello" });
n.append("New Note", "\nMore content");

// Daily notes
n.dailyEnsure();
n.dailyAppend("- Met with team");

// Everything else
n.tags();
n.tasks({ todo: true });
n.linksBack("Architecture");
n.outline("Architecture");
n.properties();
n.bookmarks();
n.config();
```

By default every search validates its index by walking the vault. A
long-lived consumer that searches in a loop can bound that with a freshness
window (milliseconds) — writes through the same process stay visible
immediately, other processes' writes appear after at most the window:

```typescript
const n = new Napkin("/path/to/project", { searchFreshnessMs: 5000 });
n.search("auth", { freshnessMs: 0 }); // per-call override: walk now
```

A host that shares its event loop with something else (a TUI, a socket, a
model turn) should call the async search instead. Same query, same results,
same options and freshness semantics — but the vault walk and every note read
use `fs.promises` with bounded concurrency, and the CPU work (term counting,
link extraction, snippets) is sliced with a yield between slices, so timers
and I/O keep running while the search is in flight:

```typescript
const results = await n.searchAsync("authentication", { limit: 20 });
const page = await n.searchPaginatedAsync("authentication", { page: 2 });
```

What stays synchronous: the index store's SQLite calls (`node:sqlite` has no
async driver). Reads are short indexed queries, a normal search writes
nothing, and the one long synchronous step is a cold build's write
transaction, which is atomic by design. On a vault where the SQLite store
cannot be used (read-only or network cache dir), the whole-vault in-memory
fallback resolves synchronously; only its content scan is async there. The
async and sync methods may be mixed freely in one process — they share the
index store and the freshness window.

Scaffold with a template (the only API that creates a vault):

```typescript
Napkin.scaffold("/path/to/project", { template: "coding" });
Napkin.vaultTemplates(); // list available templates
```

Set a **global vault** (used when no `.napkin/` exists at or above the
working directory) in `~/.config/napkin/config.json`:

```json
{ "vault": "/path/to/vault" }
```

All SDK methods return typed data and throw errors on failure. No `console.log`, no `process.exit`.

To resolve a vault without loading the SDK (a host that loads napkin on
first use, for example), import the vault module on its own. It depends only
on node builtins, and `new Napkin(path)` resolves the vault with the same
`findVault`:

```typescript
import { findVault, NAPKIN_MARKER, VaultNotFoundError } from "@cad0p/napkin/vault";

const vault = findVault("/path/to/project"); // throws VaultNotFoundError
```

To build the overview without loading the whole SDK — a short-lived
process that only needs the vault map — import the slim overview entry. It
returns exactly what `Napkin#overview` returns and skips the search,
bases, canvas, tasks, and templates modules:

```typescript
import { buildVaultOverview } from "@cad0p/napkin/overview";

const overview = buildVaultOverview("/path/to/project"); // = new Napkin(path).overview()
```

All entries also resolve through `require()` (Node's `require(esm)`), which
returns the same module instance as `import`.

---

## Progressive Disclosure

napkin is designed as a memory system for agents. Instead of dumping the full vault into context, it reveals information gradually:

| Level | Command | Tokens | What it does |
|-------|---------|--------|-------------|
| 0 | `NAPKIN.md` | ~200 | Project context note |
| 1 | `napkin overview` | ~1-2k | L0 + vault map with TF-IDF keywords |
| 2 | `napkin search <query>` | ~2-5k | Ranked results with snippets |
| 3 | `napkin read <file>` | ~5-20k | Full file content |

## Benchmarks

napkin includes agentic retrieval benchmarks in `bench/`. The headline result is [LongMemEval](https://arxiv.org/abs/2410.10813) (ICLR 2025), which tests long-term conversational memory across 500 questions.

| Dataset | Sessions | pi + napkin | Best prior system | GPT-4o full context |
|---------|----------|-------------|-------------------|---------------------|
| Oracle | 1-6 | **92.0%** | 92.4% | 92.4% |
| S | ~40 | **91.0%** | 86% | 64% |
| M | ~500 | **83.0%** | 72% | n/a |

Zero preprocessing. No embeddings, no graphs, no summaries. Just BM25 on filenames plus a substring content scan, ranked with backlink and recency boosts.

See [`bench/README.md`](bench/README.md) for details and usage.

---

## Vault Structure

`.napkin/` holds config. Content lives in the project directory alongside `.obsidian/`:

```
my-project/
  .napkin/                  # napkin config + caches
    config.json             # Unified config (syncs to .obsidian/)
    *-cache.json            # Search/overview caches (auto-managed)
  .obsidian/                # Obsidian config (auto-generated)
  NAPKIN.md                 # Context note (Level 0)
  decisions/                # Template-defined directories
  architecture/
  Templates/                # Note templates
  src/                      # Your project (not in vault)
```

## Templates

Scaffold a vault with a domain-specific structure:

```bash
napkin init --template coding    # decisions/, architecture/, guides/, changelog/
napkin init --template company   # people/, projects/, runbooks/, infrastructure/
napkin init --template product   # features/, roadmap/, research/, specs/, releases/
napkin init --template personal  # people/, projects/, areas/, references/
napkin init --template research  # papers/, concepts/, questions/, experiments/
```

Each template includes directory structure, `_about.md` files, Obsidian note templates, and a `NAPKIN.md` skeleton.

---

## For Agents

Every command supports `--json` for structured output and `-q` for raw output:

```bash
napkin overview --json          # Structured vault map
napkin search "auth" --json     # Ranked results as JSON
napkin read "Note" -q           # Raw markdown, nothing else
```

The package ships two agent skills in `skills/` — **distill** (turn a working
session into vault notes: gate, dedup via search, merge over create) and
**tend** (periodic upkeep: broken links, orphans, duplicates, tag sprawl).
Point your agent's skill loader at them or copy them into its skills directory.

---

## CLI Reference

### Global Flags

| Flag | Description |
|---|---|
| `--json` | Output as JSON |
| `-q, --quiet` | Suppress output |
| `--vault <path>` | Vault path (default: auto-detect from cwd) |
| `--copy` | Copy output to clipboard |

### Core

```bash
napkin vault                          # Vault info
napkin overview                       # Vault map with keywords
napkin update                         # Update the napkin CLI
napkin read <file>                    # Read file contents
napkin create "Note" $'# Hello\nFirst note.'   # Create with content
napkin append "Note" $'\n## Update\nNew info.'   # Append to file
napkin prepend "Note" $'---\ntags: [new]\n---'   # Prepend frontmatter
napkin move "Note" Archive            # Move to folder
napkin rename "Note" "Renamed"        # Rename file
napkin delete "Note"                  # Move to .trash
napkin search "meeting"               # Ranked search with snippets
napkin search "TODO" --no-snippets    # Files only
echo "piped content" | napkin append "Note"  # Stdin support
```

### Landing - `napkin land`

The deterministic integration step of a distill run: it autocommits the main checkout into commit (a), replays a run's note ops onto a fresh `origin` tip into commit (b), pushes with a plain push as the compare-and-swap, and fast-forwards the checkout. Never force-pushes, never rewrites a path it did not change, never commits a stale copy.

```bash
napkin land --ops <file> --run <id> --scratch <dir>  # Land a run's ops (prints "landed <sha>")
napkin land --status                                # Base, files commit (a) would carry, previous run
napkin land --continue --run <id>                   # Resume after a conflict (use the printed command)
napkin land --explain conflicts                     # Also: --help <topic>
```

A conflict writes the sides to `<scratch>/land/conflicts/` and the authoritative state to `<git-common-dir>/napkin-land/<run>-<hash>/state.json` (outside the child-writable scratch), prints the sides and the exact next command, and exits 13. The printed `--continue` carries `--run`, which names the private state. A side a filter could not produce is written as `<path>.<side>.unavailable`, never as an empty file that reads like the real side.

A path under a `filter` or a `text`/`eol` attribute is stored and read through git's own conversion, as `git add` and a checkout would: a carried file enters history as its clean form (a git-lfs pointer), the git-side reads that a merge or an op replays come back smudged, and attributes are taken from the tree being read (git 2.41+) rather than the checkout's stale ones. Below git 2.41 land reads the checkout's attributes and refuses, as a `LandError` with the fast-forward remedy in both land and `--status`, only a base whose `.gitattributes` differ. An attribute that names a filter driver this machine never configured (`git lfs install` not run) is refused the same way, never stored as raw bytes: git silently ignores an undefined driver. A path a filter cannot produce — a missing git-lfs object, a filter program that is not installed — is refused as a `filter-failed` conflict instead of pushing raw bytes or writing pointer text over a note, and land never commits the raw fallback git uses when a filter with `required` unset fails. Landing a filtered path needs git 2.11 or newer (`cat-file --filters`); below that, unfiltered paths still land byte for byte and a filtered one is refused with the version named. Attribute reads are batched per tree: a land takes at most five `check-attr` calls (the plan's worktree, HEAD and base, commit (b)'s tree, and the sync's tip), and the round-2 review's 35k-note LFS vault measured two to three per land, constant in the vault's size.

A successful land keeps no state for its run: the directory is removed with the run, a re-run of the same ops is reported already-present instead of doubling a line, and `--status` reads the previous boundary from the commit trailers. Only a blocked run has state, and it is kept for 14 days after its last attempt (longer than the 7 days pi-napkin keeps a conflicted scratch) before the next land reclaims it, best-effort.

### Files & Folders - `napkin file`

```bash
napkin file info <name>               # File info (path, size, dates)
napkin file list                      # List all files
napkin file list --ext md             # Filter by extension
napkin file list --folder Projects    # Filter by folder
napkin file folder <path>             # Folder info
napkin file folders                   # List all folders
napkin file outline "note"            # Heading tree
napkin file wordcount "note"          # Word + character count
```

### Daily Notes - `napkin daily`

```bash
napkin daily today                    # Create today's daily note
napkin daily path                     # Print daily note path
napkin daily read                     # Print daily note contents
napkin daily append "- [ ] Buy groceries"
napkin daily prepend "## Morning"
```

### Tags - `napkin tag`

```bash
napkin tag list                       # List all tags
napkin tag list --counts              # With occurrence counts
napkin tag list --sort count          # Sort by frequency
napkin tag info --name "project"      # Tag info
napkin tag aliases                    # List all aliases
```

### Properties - `napkin property`

```bash
napkin property list                  # List all properties
napkin property list --file "note"    # Properties for a file
napkin property read --file "note" --name title
napkin property set --file "note" --name status --value done
napkin property remove --file "note" --name status
```

### Tasks - `napkin task`

```bash
napkin task list                      # List all tasks
napkin task list --todo               # Incomplete only
napkin task list --done               # Completed only
napkin task list --daily              # Today's daily note tasks
napkin task show --file "note" --line 3 --toggle
```

### Links - `napkin link`

```bash
napkin link out --file "note"         # Outgoing links
napkin link back --file "note"        # Backlinks
napkin link unresolved                # Broken links
napkin link orphans                   # No incoming links
napkin link deadends                  # No outgoing links
```

### Bases - `napkin base`

```bash
napkin base list                      # List .base files
napkin base views --file "projects"   # List views
napkin base query --file "projects"   # Query default view
napkin base query --file "projects" --view "Active" --format csv
napkin base create --file "projects" --name "New Item"
```

### Canvas - `napkin canvas`

```bash
napkin canvas list                    # List .canvas files
napkin canvas read --file "Board"     # Dump canvas
napkin canvas nodes --file "Board"    # List nodes
napkin canvas create --file "Board"   # Create empty canvas
napkin canvas add-node --file "Board" --type text --text "# Hello"
napkin canvas add-edge --file "Board" --from abc1 --to def2
napkin canvas remove-node --file "Board" --id abc1
```

### Templates - `napkin template`

```bash
napkin template list                  # List note templates
napkin template read --name "Daily Note"
napkin template insert --file "note" --name "Template"
```

### Bookmarks - `napkin bookmark`

```bash
napkin bookmark list                  # List bookmarks
napkin bookmark add --file "note"     # Bookmark a file
```

### Config - `napkin config`

```bash
napkin config show                    # Show full config
napkin config get --key search.limit  # Get a value
napkin config set --key search.limit --value 50
```

### Graph - `napkin graph`

```bash
napkin graph                          # Interactive vault graph
```

Force-directed graph of vault notes and wikilinks. Click nodes to read content in a sidebar.

---

## File Resolution

Files can be referenced two ways:
- **By name** (wikilink-style): `"Active Projects"` - searches all `.md` files by basename
- **By path**: `"Projects/Active Projects.md"` - exact path from vault root

---

## Architecture

```
src/
  index.ts       # SDK exports: Napkin class + all types
  sdk.ts         # Napkin class wrapping core modules
  main.ts        # CLI entry (Commander) - thin wrapper
  core/          # Pure logic, returns data, no stdout
  commands/      # CLI wrappers: parse args → sdk → format + print
  utils/         # Shared utilities (files, frontmatter, markdown, etc.)
```

Core modules never call `console.log`, `process.exit`, or import output utilities. They return typed data and throw errors. The CLI commands are thin wrappers that instantiate the SDK, call methods, and format the output.

---

## Pi Integration

For [pi](https://github.com/badlogic/pi) users, install [pi-napkin](https://github.com/cad0p/pi-napkin) — vault context injection, `kb_search`/`kb_read` tools, and automatic distillation.

```bash
pi install git:github.com/cad0p/pi-napkin
```

---

## Development

```bash
pnpm install
pnpm dev -- vault --json
pnpm test
pnpm check
```

### Search eval harness

Search ranks by a composite of basename BM25, content term frequency,
backlinks and recency, so a change to matching or ranking needs evidence
rather than a couple of fixtures. `scripts/search-eval` records ranked
results for a query set and compares a later run against them.

```bash
# Record a baseline (one query per line; blank lines and # comments ignored)
pnpm eval:search --vault /path/to/vault --queries /path/to/queries.txt \
  --record /data/eval/baseline.json

# Behaviour-preserving gate: same files, same order, same scores
pnpm eval:search --vault /path/to/vault --compare /data/eval/baseline.json

# Intended ranking change: metrics, latency, worst queries
pnpm eval:search --vault /path/to/vault --compare /data/eval/baseline.json \
  --mode ranking --report /data/eval/report.md

# Quality gate for a change that is *meant* to alter results (#108)
pnpm eval:search --vault /path/to/vault --compare /data/eval/baseline.json \
  --mode judge --judge-model "provider/fast-model" \
  --report /data/eval/judge.md --judge-json /data/eval/judge.json
```

- **identity** (default) is the gate for changes meant to be
  behaviour-preserving (#85, delta backlinks, freshness, the store seam):
  exit 1 if any query returns a different file, a different order, or a
  score differing by more than `--epsilon` (default 1e-9).
- **ranking** is for intended matching/ranking changes: it reports recall,
  recall@10, top-10 Jaccard, rank-biased overlap (p=0.9) and Kendall tau on
  the shared files, aggregated as mean/median/p10, plus the worst 20 queries
  with the baseline files missing from the candidate top-10.
- Both modes report latency (cold first query, p50, p95), the longest
  event-loop block the run imposed (`perf_hooks.monitorEventLoopDelay` max)
  and peak RSS.
- `--async` runs the queries through `Napkin.searchAsync` instead (#102).
  Identity mode then gates the async path against a sync baseline; the
  latency line reports both runs' wall time and longest event-loop block, so
  "same results, different blocking" is one command:
  `pnpm eval:search --vault V --compare baseline.json --async`.
  `scripts/search-async-bench.mjs` does the same measurement without a
  baseline (per query: wall time and longest block).
- Search goes through `Napkin.search`, so the harness measures what SDK and
  CLI users get; snippets are disabled because they do not affect ranking.
- Record and compare must see the same vault. Each baseline stores a
  fingerprint of the indexed files (path + size + mtime) and a mismatch is
  reported (`--strict-vault` fails instead). Recency is normalised inside
  the result set rather than against the clock, so scores are stable, and
  the harness drops `.napkin/search-cache.json` before each run
  (`--reuse-cache` keeps it) so both runs build the same index.
- `--sample N --seed S` records a reproducible subset, for query sets whose
  full run costs more than a review cycle.
- **judge** answers "better or worse", which identity and ranking cannot.
  Only queries whose top-k lists (default 10) differ are judged: identical
  lists are ties without a model call. For each one an LLM sees the query
  and both lists as unlabelled A and B — each hit carrying the vault-relative
  path, note title (first H1, else basename) and an excerpt read from the
  vault at judge time, built identically for both sides — and answers JSON
  `{"winner":"A"|"B"|"tie","reason":"..."}`. Every query is judged twice
  with A and B swapped to cancel position bias; disagreeing verdicts count as
  a tie, and unparseable output is retried once, then excluded as an error.
  The candidate is the live run, or a second recording with
  `--candidate other.json`.
- The judge exits 1 when the pass rule fails: wins ≥ losses, the lower bound
  of the 95% bootstrap CI (10k seeded resamples) of the net win rate (W−L)/N
  above −0.05, and no exact-title loss (a query equal to a note's basename,
  normalized, that was in the baseline top-k must stay in the candidate
  top-k). With very few differing queries the bootstrap CI is necessarily
  wide, so a tiny sample cannot clear the floor: that is intentional, the
  gate wants enough judged pairs to be confident. The report also carries the
  ranking metrics, the 10 worst losses
  with both lists side by side plus the judge reasons, and calls, cache
  hits, wall time and tokens.
- `--judge-model` is required (there is no default model): use a fast one
  during development and a strong one for the run that decides a merge.
  `--judge-concurrency` (default 4) bounds concurrent calls, `--judge-cmd`
  replaces the `pi` executable (tests use a fake), and verdicts are cached
  under `$TMPDIR/napkin-search-eval-judge` (`--judge-cache`, `none`
  disables), keyed by sha256 of model + prompt, so a re-run only pays for new
  pairs.
- The judge runs `pi -p --mode json --model <model>` with `--no-session
  --no-extensions --no-skills --no-prompt-templates --no-context-files
  --no-tools --no-themes` and the prompt on stdin. Loading extensions would
  add hundreds of MB per call, so those flags matter.
- **Privacy**: judge prompts carry note paths, titles and short excerpts, and
  go to whatever model `--judge-model` names. Run judge mode locally on
  private vaults only — never in CI. CI exercises it with a fake judge
  command on the synthetic fixture vault.
- **signal modes** (#141) measure the engine itself rather than compare two
  runs. `--clicks <sessions-dir>` mines pi session logs for `kb_search` calls
  followed by a `kb_read` of a note (native calls and calls nested in
  `codemode`), re-runs the clicked queries and reports MRR@30, R@10 and R@30;
  `--share` reports the largest single-file share of top-10 lists over
  `--queries`; `--rss N` runs N sequential searches in one process and
  samples RSS, anonymous (`RssAnon`), heapUsed and external after each one and
  after a forced GC (the CLI re-executes itself with `--expose-gc`, and
  reuses the on-disk index because a probe measures steady state). Each mode
  writes its machine-readable report with `--json`, and
  `scripts/search-eval/README.md` records today's numbers with the commands
  that produce them.
- `--beir <dataset-dir> --beir-vault <dir>` converts a downloaded BEIR
  dataset to a vault and scores nDCG@10, R@100, MRR@10 and empty results with
  trec_eval conventions. It needs the dataset on disk, so
  `.github/workflows/search-eval-beir.yml` runs it on `workflow_dispatch`
  only, while `ci.yml` runs the three signal modes on the fixture vault with
  no network.
- CI runs the harness tests on a synthetic fixture vault in
  `scripts/fixtures/search-eval`; real query sets and real vaults stay
  outside the repo, and judge tests always inject a fake judge command — no
  test or CI run touches the network or a real model.

## License

MIT
