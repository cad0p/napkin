# Changelog

All notable changes to this project will be documented in this file.

## [calver-released]

<!-- USER-EDITABLE SECTION START -->
<!-- Add your curated release notes here. -->
<!-- USER-EDITABLE SECTION END -->

### 🚀 Features

- *(vault)* Export findAncestorConfigDir alongside findAncestorVault (closes #74)
- *(vault)* Export NAPKIN_MARKER, single-source the marker name (closes #76)
- *(vault)* Prohibit $HOME/.napkin as a vault root (closes #78)
- *(scripts)* Search eval harness for accuracy and ranking (closes #90) ([#98](https://github.com/cad0p/napkin/pull/98))
- *(scripts)* LLM-judge mode for the search eval harness (closes #108) ([#110](https://github.com/cad0p/napkin/pull/110))
- *(search)* SQLite index store with per-file writes (closes #106) ([#111](https://github.com/cad0p/napkin/pull/111))
- *(exports)* @cad0p/napkin/vault subpath and a default condition for require(esm) (closes #121) ([#122](https://github.com/cad0p/napkin/pull/122))
- *(land)* A distill run lands its ops through napkin land (closes #175, closes cad0p/pi-napkin#175)
- *(sdk)* Async search — searchAsync / searchPaginatedAsync (closes #102) ([#140](https://github.com/cad0p/napkin/pull/140))
- *(search-eval)* Click metrics, top-10 share, RSS probe and a BEIR job (closes #141) ([#150](https://github.com/cad0p/napkin/pull/150))
- *(search)* Store v3 with an FTS5 index built in a child process, behind search.engine (closes #142) ([#149](https://github.com/cad0p/napkin/pull/149))
- *(search)* The FTS5 index answers by default, the scan engine becomes the opt-out (closes #164)
- *(check)* One frontmatter validator for YAML, Obsidian+SilverBullet tags and references (closes #81)
- *(notes)* Max_chars limits a note's own size, and NAPKIN.md has 1,200 (closes #172)

### 🐛 Bug Fixes

- *(links)* Keep malformed percent-encoded markdown targets instead of throwing (closes #82)
- *(search)* Answer folder-scoped searches from the whole-vault index (closes #87)
- *(search)* Persist the incremental diff, atomically and throttled (closes #84)
- *(search)* Read note text from disk instead of caching it (closes #85) ([#95](https://github.com/cad0p/napkin/pull/95))
- *(search)* Keep basename BM25 stats exact across incremental updates (closes #100) ([#103](https://github.com/cad0p/napkin/pull/103))
- *(ignore)* Key the cache fingerprint on ignore-file content, not absolute path and mtime (closes #128) ([#129](https://github.com/cad0p/napkin/pull/129))
- *(frontmatter)* Parse without gray-matter's unbounded cache by default (closes #132) ([#134](https://github.com/cad0p/napkin/pull/134))
- *(land)* A daily op on a missing note creates it without a template (closes #137) ([#144](https://github.com/cad0p/napkin/pull/144))
- *(land)* A landed run keeps no state, abandoned states are reclaimed after 14 days (closes #136) ([#145](https://github.com/cad0p/napkin/pull/145))
- *(land)* Resolve a symlinked --vault and scratch to physical paths (closes #138) ([#146](https://github.com/cad0p/napkin/pull/146))
- *(land)* Read and write paths under a clean filter (git-lfs) through git's filters (closes #139) ([#147](https://github.com/cad0p/napkin/pull/147))
- *(search)* Publish the build lock with its owner instead of creating it empty (closes #159)
- *(land)* A checkout that moved after the snapshot reaches the tip (closes #162)
- *(overview)* One transaction per run, and a broken database is rebuilt and reported (closes #174, closes #175) ([#176](https://github.com/cad0p/napkin/pull/176))
- *(overview)* The long wait ends with its run, and other review findings (closes #177) ([#178](https://github.com/cad0p/napkin/pull/178))
- *(land)* A replace op keeps the dollar signs of its new text (closes #184)

### 💼 Other

- Compile to dist + exports map, drop jiti runtime wrapper (fixes #71) ([#72](https://github.com/cad0p/napkin/pull/72))
- Diff the freshness walk one directory at a time against the store (closes #148)
- Fuse the word list and the name list, each read 300 deep (closes #166)
- The first search of a process answers from the published generation and walks in a child (closes #169)
- A distill's commit can say which chat its notes came from (closes #179)
- A path the machine cannot read is left out, and the rest of the notes land (closes #188)

### 🚜 Refactor

- *(search)* Put search-cache persistence behind an IndexStore seam (closes #104) ([#105](https://github.com/cad0p/napkin/pull/105))

### ⚡ Performance

- *(search)* Update backlink counts by delta in the incremental diff (closes #92) ([#99](https://github.com/cad0p/napkin/pull/99))
- *(search)* Skip the stat walk inside a freshness window, see own writes (closes #93) ([#101](https://github.com/cad0p/napkin/pull/101))
- *(overview)* Cache FolderData per folder, rebuild only changed folders (closes #86) ([#107](https://github.com/cad0p/napkin/pull/107))
- *(search)* Query the SQLite store per search instead of loading the index (closes #109) ([#113](https://github.com/cad0p/napkin/pull/113))
- *(overview)* Walk the vault only to the configured depth (closes #117) ([#119](https://github.com/cad0p/napkin/pull/119))
- *(overview)* Per-note term blobs so a miss re-reads only the changed notes (closes #118) ([#120](https://github.com/cad0p/napkin/pull/120))
- *(overview)* Slim @cad0p/napkin/overview entry (closes #123) ([#124](https://github.com/cad0p/napkin/pull/124))
- *(overview)* Folder-term rows in SQLite, per-note deltas and SQL top-k scoring (closes #125, closes #126, closes #127) ([#130](https://github.com/cad0p/napkin/pull/130))
- *(overview)* Cold build in batches without an in-memory term dictionary (closes #131) ([#133](https://github.com/cad0p/napkin/pull/133))

### 🧪 Testing

- Keep the suite and the eval harness off the developer's global vault (closes #152) ([#153](https://github.com/cad0p/napkin/pull/153))
- *(search)* Assert the FTS build leaves the parent's loop free without a tight wall-clock bound (closes #155) ([#156](https://github.com/cad0p/napkin/pull/156))

### ⚙️ Miscellaneous Tasks

- Drop pkg.pr.new preview publishing (closes #78) ([#80](https://github.com/cad0p/napkin/pull/80))
- *(package)* Declare engines node >=22.13 and test the floor in CI (closes #91) ([#97](https://github.com/cad0p/napkin/pull/97))


## [0.14.0] - 2026-08-12

<!-- USER-EDITABLE SECTION START -->
**First-run experience overhaul** — napkin no longer does surprising things when it can't find a vault:

- **No more silent vault creation.** Commands run outside any vault now fail fast (exit code 4) with an actionable message: run `napkin init`, pass `--vault <path>`, or set a global vault in `~/.config/napkin/config.json`. Stray `.napkin/` dirs in random directories (including agent workspace dirs) are gone.
- **The legacy embedded layout is refused with a migration hint** — a `.napkin/` whose config lacks an explicit `vault.root` is no longer guessed at. The layout is always explicit: `"vault": {"root": ".."}` (sibling layout — the init/goldmine standard) or `"root": "."` (keep content inside `.napkin/`).
- **`napkin init` self-registers the vault as the machine default**: the first vault you create writes `~/.config/napkin/config.json` automatically, so commands (and pi's kb tools / distill) resolve it from any directory. An existing valid default is never overwritten, and init refuses to run inside an existing vault tree.
- **Config sync fix**: when `vault.obsidian` is omitted, Obsidian files now sync to `<contentRoot>/.obsidian` — the directory napkin actually reads (goldmine's config shape).
- SDK: `new Napkin()` throws `VaultNotFoundError` (exported from the package root) when no vault exists — `Napkin.scaffold()` remains the only creation API.
<!-- USER-EDITABLE SECTION END -->

### 🚀 Features

- *(init)* Register the created vault as global default when none exists ([#69](https://github.com/cad0p/napkin/pull/69))

### 🐛 Bug Fixes

- *(vault)* Never auto-create a vault in findVault ([#67](https://github.com/cad0p/napkin/pull/67))
- *(vault)* Refuse the legacy embedded layout instead of guessing it ([#68](https://github.com/cad0p/napkin/pull/68))

### 📚 Documentation

- Port AGENTS.md from pi-napkin (drop goldmine vault line — mandate via system prompt) ([#65](https://github.com/cad0p/napkin/pull/65))

### ⚙️ Miscellaneous Tasks

- *(changelog)* Drop stale duplicate [calver-released] block + temp validator disable ([#63](https://github.com/cad0p/napkin/pull/63))
- Re-enable validate-package-version ([#64](https://github.com/cad0p/napkin/pull/64))


## [0.13.2] - 2026-08-11

<!-- USER-EDITABLE SECTION START -->
- **`napkin overview` now exposes the vault's absolute root** — fixes sessions (agent or CLI) that didn't know where the vault lives:
  - `Napkin.overview()` returns a `root` field (the vault content root, attached fresh at the SDK layer after the core result — never cached, so a moved vault can never serve a stale path)
  - The CLI prints `Vault root: <path> (napkin vault --json | jq -r .path)` in human output; `napkin overview --json` carries `root` too
  - pi-napkin's agent context starts with the same line — injected sessions always know the vault path without discovery commands
<!-- USER-EDITABLE SECTION END -->

### 🚀 Features

- *(ci)* Manual npm publish via workflow_dispatch ([#58](https://github.com/cad0p/napkin/pull/58))
- *(overview)* Attach vault root at SDK layer — CLI + consumers share ([#60](https://github.com/cad0p/napkin/pull/60))

### 🧪 Testing

- *(update)* Managed-resolution coverage for yarn and bun global installs ([#57](https://github.com/cad0p/napkin/pull/57))

### ⚙️ Miscellaneous Tasks

- Drop packageManager field — unblocks release action publish ([#55](https://github.com/cad0p/napkin/pull/55))

### ◀️ Revert

- *(ci)* Remove workflow_dispatch manual publish (breakglass) ([#59](https://github.com/cad0p/napkin/pull/59))


## [0.13.1] - 2026-08-10

<!-- USER-EDITABLE SECTION START -->
- **`napkin update` now uses the package manager that actually installed napkin** — fixes the EEXIST failure when pnpm's shim owns the global bin but the updater fell back to npm:
  - Install-method detection from the running module's on-disk location (pnpm / npm / yarn / bun layouts), cross-verified against the package manager's real global root (`npm root -g`, `pnpm root -g`, `yarn global dir`, `bun pm bin -g`) — no more PATH guessing, no more duplicate global installs
  - Unknown or non-global installs (dev checkout, local project dependency, npx) now print an instruction instead of blindly running `npm install -g`
  - Also fixed `command -v` probing that exec'd a binary absent on some systems, which silently defaulted the updater to npm even when pnpm had installed napkin
<!-- USER-EDITABLE SECTION END -->

### 🐛 Bug Fixes

- *(update)* Detect the actual package manager instead of guessing from PATH ([#53](https://github.com/cad0p/napkin/pull/53))


## [0.13.0] - 2026-08-10

<!-- USER-EDITABLE SECTION START -->
- **Ignore support** (upstream [#20](https://github.com/Michaelliv/napkin/issues/20), fork-first): napkin now excludes files and directories from indexing and basename resolution via three unioned sources:
  - `.napkinignore` at the vault root — gitignore-style patterns, honored whenever present (no config needed)
  - `.gitignore` at the vault root — honored by default (`ignore.respectGitignore: true`)
  - dot-prefixed entries (files and folders) — Obsidian "hidden files" parity (`ignore.dotfiles: true`, opt-out)
  - Scope: vault root only (no nested `.gitignore`/`.napkinignore`, no walking above the vault); negation (`!`) works within each file; union across sources
  - Index-only semantics: ignored files are hidden from search/overview/links/templates/graph but `napkin read <exact-path>` still works (basename resolution of ignored files fails) — documented in `docs/configuration.md`
  - Search-cache invalidation: ignore state is fingerprinted into `search-cache.json`, so any ignore change (config toggle, `.napkinignore`, or `.gitignore` edit) triggers a cold rebuild — no manual cache clearing
  - New dependency: `ignore` (gitignore matcher)
<!-- USER-EDITABLE SECTION END -->

### 🚀 Features

- Ignore support — .napkinignore + .gitignore + dotfiles (upstream #20) ([#51](https://github.com/cad0p/napkin/pull/51))


## [0.12.4] - 2026-08-09

<!-- USER-EDITABLE SECTION START -->
- **Doc accuracy pass** (subagent audit of the #43 sync diff): README now
  describes the shipped search engine (MiniSearch basename index + substring
  content scan + backlink/recency composite — the ferrosearch claim was stale),
  SDK example imports `@cad0p/napkin`, `distill.*` config keys attributed to
  the pi-napkin distill extension, cache-invalidation doc covers
  `collapseDepth`/`maxRows`/`templates.folder`, CLI search help mentions the
  content scan.
- **Branding**: 🧻 → 📜 scroll emoji (README, package description, CLI
  version/help) to match pi-napkin.
<!-- USER-EDITABLE SECTION END -->

### 📚 Documentation

- Fix post-sync accuracy (subagent audit of #43 diff) ([#48](https://github.com/cad0p/napkin/pull/48))
- *(branding)* 🧻 → 📜 scroll emoji — match pi-napkin ([#50](https://github.com/cad0p/napkin/pull/50))


## [0.12.3] - 2026-08-09

<!-- USER-EDITABLE SECTION START -->
Restore the fork's overview defaults — `collapseDepth: 2, maxRows: 100`
(DEFAULT_CONFIG). The 0.12.2 upstream sync had lowered them to
upstream-identical 1/0 to keep the equivalence oracle green, which silently
removed the 100-row session-context cap (pi-napkin's bloat protection) and
the depth-1 taxonomy protection, and forced pi-napkin to re-implement
divergent defaults. Now:

- fork defaults restored; upstream-identical behavior (1/0) remains
  available via explicit opts / config and is what the equivalence oracle
  and two of the three golden option sets pin
- golden "default options" snapshot regenerated: depth-1 folders
  (imports/, decisions/, people/, contracts/) are no longer collapse
  targets at default
- new config-contract test pins the defaults (100-row cap + truncated
  tail + depth-1 protection)
- pi-napkin follow-up: drop its divergent extension fallback (0.6.3)
<!-- USER-EDITABLE SECTION END -->

### 🐛 Bug Fixes

- *(overview)* Restore fork defaults collapseDepth 2 / maxRows 100 ([#46](https://github.com/cad0p/napkin/pull/46))


## [0.12.2] - 2026-08-09

<!-- USER-EDITABLE SECTION START -->
Sync with upstream Michaelliv/napkin v0.9.1–v0.9.2, **minus the search engine
swap** (keeps the fork's Approach G search — the ferrosearch variant regressed
in the 3-way benchmark: cold +149%, warm +33% with 6.3s outliers, RSS +35%,
disk +55%, and hub-file relevance losses; see PR #42 for the experiment and the
benchmark table in the PR #43 body).

Adopted from upstream:
- **Overview 3.7× perf rewrite + mtime-fingerprint cache** — new
  `.napkin/overview-cache.json`; warm overview ~80ms on Goldmine (was ~1755ms),
  CLI warm 1865ms vs 3800ms (was cache-less). Default output byte-identical
  (proven by upstream's golden + equivalence oracle suites, vitest-migrated).
- **gray-matter cache-poisoning fix** (`safeMatter`) — malformed YAML no longer
  leaks raw frontmatter into tags after a failed parse.
- **`file outline` subcommand** (the CLI previously lacked what README shipped)
  + static package.json import (bun-binary-safe, works under jiti/tsx too).
- **Agent skills** `distill` + `tend` now shipped in the package (`files`).
- Docs: overview keyword-extraction catch-up, configuration.md cache +
  engine sections, README skills/update sections.

Fork changes preserved (re-applied on top of upstream): collapseDepth/maxRows
option-gated (defaults unchanged), incremental search cache, pagination/page
hints/outline nudge, pnpm+vitest stack, fork-only workflows/bench/scripts.
<!-- USER-EDITABLE SECTION END -->

### 💼 Other

- Upstream v0.9.1–v0.9.2 minus search engine swap — keeps Approach G search, gains overview cache + gray-matter fix (bench-verified) ([#43](https://github.com/cad0p/napkin/pull/43))


## [0.12.1] - 2026-08-07

<!-- USER-EDITABLE SECTION START -->
Paginated reads never exceed the advertised page size: the always-appended page
hint + outline nudge are now budgeted with the exact worst-case hint for the
actual page-count magnitude. Previously the reserve assumed at most 6-digit page
counts, so files with >= 1,000,000 pages (> ~50GB) emitted pages 1 char over
`pageSize`. Byte-identical output for page counts <= 999999.
<!-- USER-EDITABLE SECTION END -->

### 🐛 Bug Fixes

- *(crud)* Reserve exact worst-case page hint for >6-digit page counts ([#40](https://github.com/cad0p/napkin/pull/40))

### ⚙️ Miscellaneous Tasks

- Give validate workflows distinct job names ([#39](https://github.com/cad0p/napkin/pull/39))


## [0.12.0] - 2026-08-07

<!-- USER-EDITABLE SECTION START -->
The vault overview now protects the top-level taxonomy: `overview.collapseDepth`
(default 2) restricts homogeneous-sibling collapse to merge targets at depth ≥ 2,
so curated namespaces (e.g. `amazon/`, `open-source/`) always render their real
children instead of one rolled-up row. A new `overview.maxRows` (default 100,
0 = unlimited) caps the listing at the most relevant folders — rows sort by
depth, then note count desc, then path — and truncated listings report exactly
how many rows/notes were dropped (`VaultOverview.truncated`), so consumers can
print an honest footer.
<!-- USER-EDITABLE SECTION END -->

### 🚀 Features

- Overview collapseDepth + maxRows — taxonomy-safe collapse and row cap ([#37](https://github.com/cad0p/napkin/pull/37))

### 📚 Documentation

- Point AGENTS.md kanban check at gh project ([#35](https://github.com/cad0p/napkin/pull/35))

### ⚙️ Miscellaneous Tasks

- *(release)* From v0.11.1 (TBD) ([#36](https://github.com/cad0p/napkin/pull/36))


## [0.11.1] - 2026-08-07

<!-- USER-EDITABLE SECTION START -->
Paginated reads (kb_read / napkin read --page) now stay within the advertised
page size: the page hint and the always-on outline nudge are reserved inside
the chunk budget instead of being appended on top, so page output never
exceeds 50,000 chars.
<!-- USER-EDITABLE SECTION END -->

### 🐛 Bug Fixes

- Budget page hint + outline nudge into read page size ([#34](https://github.com/cad0p/napkin/pull/34))

### 📚 Documentation

- Point AGENTS.md vault check at kb tools ([#31](https://github.com/cad0p/napkin/pull/31))
- Make AGENTS.md bootstrap mandatory for every request ([#33](https://github.com/cad0p/napkin/pull/33))


## [0.11.0] - 2026-08-07

<!-- USER-EDITABLE SECTION START -->
<!-- Add your curated release notes here. -->
<!-- USER-EDITABLE SECTION END -->

### 🚀 Features

- Always nudge toward outline (search pagination + multi-page reads) ([#27](https://github.com/cad0p/napkin/pull/27))

### 📚 Documentation

- *(changelog)* Changes from v0.10.1 to v0.10.1-20260807.0 ([#29](https://github.com/cad0p/napkin/pull/29))

### ⚙️ Miscellaneous Tasks

- Re-trigger release after GitHub Actions outage ([#28](https://github.com/cad0p/napkin/pull/28))

## [0.10.1] - 2026-08-03

<!-- USER-EDITABLE SECTION START -->
Critical hotfix for the warm-path search regression introduced in 0.10.0.
After the first cold search built the on-disk cache, every subsequent search
silently lost all content matches (returned only basename hits — e.g. 22
results instead of 388 on a large vault). See #22 for the deep A-vs-B
analysis.
<!-- USER-EDITABLE SECTION END -->

### 🐛 Bug Fixes

- *(search)* Restore warm-path content recall by persisting content in cache ([#22](https://github.com/cad0p/napkin/pull/22)) ([#23](https://github.com/cad0p/napkin/pull/23))


## [0.10.0] - 2026-08-01

<!-- USER-EDITABLE SECTION START -->
Search performance rewrite: `napkin search` now returns results on large
vaults within seconds — the previous implementation could take minutes.

### Highlights

- **Search is now interactive on large vaults.** On a 2714-file / 70MB vault
  (the Goldmine reference), cold search went from **3m55s → ~2.5–3.9s**,
  warm from 4.9s → ~2.0–3.4s, and touch-one-file from **3m51s → ~2.1s**.
  The target: **≤5s** for all three, met.
- **Scales linearly, not quadratically.** The backlink computation was
  fused into the index build (removing an O(n²) walk — ~4 min of per-link
  `listFiles`). Latency-vs-vault-size grows extremely slowly (search work
  ~0.25ms/file cold, ~0.08ms/file warm; a 10k-file vault extrapolates to
  ~4.1s cold).
- **Incremental reindexing.** Only changed files are re-indexed after a
  note edit (touch-one-file: 3m51s → ~2.1s) instead of the whole vault.
- **Smaller cache.** The on-disk search cache shrank 17.5MB → 2.2MB.

### How it works

- MiniSearch now indexes **basenames only** (~70ms build) instead of full
  content (~12s); content is matched at query time via an in-memory
  case-insensitive substring scan (~100ms over 27MB). Ranking is preserved:
  `bm25 × 2 + tf × 0.05 + backlinks × 0.5 + recency × 1.0`.
- Index staleness detection now keys on **mtime + size** (ext4/tmpfs report
  the same `mtimeMs` for rapid successive writes, which mtime-only diffing
  missed — same-tick edits now invalidate correctly).
- A module-scope memory cache persists the index across in-process calls
  (the pi extension path gets ~230ms warm searches).

### Upgrade notes

- Behavior- and API-compatible. Search results, ranking, `--page`/`--limit`
  and `--section` work as before; only internals + speed changed.
- If you hit the rare same-tick same-size edit (identical byte length within
  the same mtime tick), the index may be stale until the next touch that
  changes size — an accepted tradeoff to keep the warm path free of full
  content reads.

<!-- USER-EDITABLE SECTION END -->

### 🐛 Bug Fixes

- *(search)* Biome lint — drop unused import, organize imports, avoid assign-in-expression in contentScan ([#21](https://github.com/cad0p/napkin/pull/21))

### ⚡ Performance

- *(search)* Approach G — basename-only MiniSearch + substring content scan; incremental mtime+size diff; fused backlinks; memory cache ([#19](https://github.com/cad0p/napkin/pull/19))

### ⚙️ Miscellaneous Tasks

- Add AGENTS.md with project onboarding instructions ([#17](https://github.com/cad0p/napkin/pull/17))


## [0.9.0] - 2026-07-21

<!-- USER-EDITABLE SECTION START -->
First release on the `@cad0p/napkin` scoped package to ship on the same
pnpm + vitest stack as `@cad0p/pi-napkin`, and the first to bring in
upstream `Michaelliv/napkin` changes since the fork diverged.

### Highlights

- **Synced with upstream v0.9.0** — noise-robust overview (structured-noise
  stripping + homogeneous-sibling collapse), `napkin update` self-update
  command, ESM-safe `graph` command, and warnings moved to stderr so
  `--json` output is always parseable.
- **Progressive disclosure API refinements** — search pagination (`--page`)
  and section reads (`--section`) for token-efficient vault access.
- **Migrated from bun to pnpm + vitest** — standardizes the toolchain
  across the cad0p fork, removes the bun runtime dependency, and drops
  the dead `build:bun*` standalone-binary scripts and `tsc`/`dist` build
  target (the package ships `src/` + `bin/napkin.js`, not `dist/`).
- **Runs TypeScript sources directly** — no committed `dist/`; the `napkin`
  bin is a tiny jiti launcher that loads `src/` directly under node.

### Upgrade notes

- **`overview.collapse`** now defaults to `true`. Real-world vaults with
  imported/converted document subtrees (OCR'd PDFs, DocuSign exports) get a
  dramatically cleaner overview. Pass `--no-collapse` to opt out.
- The `overview --json` output gains an additive `collapsedFolders` field
  (only present when a folder rolls up subfolders).
- `napkin update` runs `pnpm add -g @cad0p/napkin@latest` (or `npm install`
  as fallback) — no external dependency on bun.
<!-- USER-EDITABLE SECTION END -->

### 🚀 Features

- Run TypeScript sources directly, drop committed dist
- Progressive disclosure API refinements (search pagination & section read) ([#10](https://github.com/cad0p/napkin/pull/10))
- Sync with upstream Michaelliv/napkin (v0.8.2 - v0.9.0) ([#14](https://github.com/cad0p/napkin/pull/14))
- Noise-robust overview with homogeneous-sibling collapse
- `napkin update` self-update command (pnpm preferred, npm fallback)
- ESM-safe `graph` command
- Warnings moved to stderr so `--json` stays parseable

### 📚 Documentation

- *(readme)* Install from the @cad0p scope, show both pnpm and npm
- *(readme)* Point pi-napkin reference at cad0p fork

### ⚙️ Miscellaneous Tasks

- Migrate from bun to pnpm + vitest, drop dead build scripts ([#15](https://github.com/cad0p/napkin/pull/15))
- Drop `build:bun*` standalone-binary scripts and `tsc`/`dist` build target
