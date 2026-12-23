# Search eval harness

`scripts/search-eval/` is the evidence behind every search change: it records
what the engine returns, compares two runs, judges which is better, and — since
#141 — measures the engine itself against the four numbers the #96 plan gates on
("today": click MRR@30, top-10 share, RSS after 20 searches, BEIR).

`pnpm eval:search` is the only entry point. `scripts/fixtures/search-eval`
holds the committed fixture vault, query set and session logs that CI runs.

| mode | command | answers |
| --- | --- | --- |
| identity (#90) | `--record` / `--compare [--mode identity]` | did a behaviour-preserving change alter any result? |
| ranking (#90) | `--compare --mode ranking` | what did an intended ranking change move? |
| judge (#108) | `--compare --mode judge --judge-model M` | is the new ranking better, per an LLM? |
| clicks (#141) | `--clicks <sessions-dir>` | what do the owner's own searches click? |
| share (#141) | `--share --queries <file>` | how concentrated is the top-10 on one note? |
| rss (#141) | `--rss <n> --queries <file>` | what does a search cost in memory? |
| BEIR (#141) | `--beir <dataset-dir> --beir-vault <dir>` | how does it score on public retrieval benchmarks? |

`--vault` names the vault directory (the one containing `.napkin/`) or any
path inside it, and is resolved through `requireVaultAt`: a path with no
marker is refused, where `findVault` would walk up and fall back to the
vault in the user's global config — a scratch run that built a generation
into the owner's real cache (#152).

The first three compare two runs (see the main README). The last four record
numbers for the engine under test; each writes a machine-readable copy with
`--json <file>` and finds its search through `Napkin.search` (or
`Napkin.searchAsync` with `--async`), so it measures exactly what SDK and CLI
users get.

## Click metrics (`--clicks`)

There is no qrels for a private vault. The closest signal is what the agent
did next: a `kb_search` followed by a `kb_read` of a note is a click, and the
rank of the clicked note in a fresh run of the same query is the metric.

```bash
pnpm eval:search --vault /path/to/vault --clicks ~/.pi/agent/sessions \
  --json /data/eval/clicks.json
```

What counts:

- **Sessions.** Every `*.jsonl` under the directory, walked recursively. Tool
  calls are the `type: "message"` entries with `message.role === "assistant"`
  and a `{type: "toolCall", id, name, arguments}` content block; results are
  the `message.role === "toolResult"` entries with the same `toolCallId`.
- **Both call shapes.** Native `kb_search` / `kb_read` calls, and the same
  calls nested in a `codemode` script (`await tools.kb_search({ query })`): the
  codemode shape is the majority of the corpus today. `--clicks-direct-only`
  mines the native shape only — that is the rule the #96 research used, and the
  only one that reproduces its numbers.
- **Which search a read belongs to.** A native call keeps the research's
  rule: the read is charged to the latest search. A `codemode` script can run
  several searches in one tool call (`Promise.allSettled` of three literal
  searches is common), so each of its searches keeps the result list its own
  rendering produced and a read is charged to the most recent one that
  rendered the path — otherwise every click of the script lands on its last
  query. When a script's output cannot be split per search (it sliced or
  relabelled the renderings) its searches share the parsed union, the latest
  one takes those reads as before, and `stats.sharedResultScripts` counts
  those scripts.
- **Window.** A read counts as the click of the search before it while fewer
  than `--clicks-window` (default 4) units have passed since that search. A
  unit is one read inside the window, or one message that carried tool calls
  and neither a search nor a read (one unit per message, however many calls it
  made); a prose-only message says nothing about the search and is not
  counted. A later search resets the count, and a search whose query is not a
  literal closes the window instead of leaving the previous query live.
- **Resolution.** A read is mapped to the vault's own file list: exact path,
  then the longest matching path suffix (absolute reads of the vault), then a
  unique basename (bare `kb_read some-note`). Reads outside the window, of
  paths that are not in the vault, or of non-notes are dropped.
- **Reads of notes the search did not return** still count by default: the
  agent opened the note while that query was live, which is a relevance
  judgement. `--clicks-returned-only` keeps only reads of a path the search
  itself rendered — the strict reading of #141 — and scores lower, because it
  discards the queries where the agent read a note it already knew.
- **Metrics**, with `best` the best rank of any clicked note:
  `MRR@30 = 1/(best+1)` when `best < 30`, else `0`; `R@10` and `R@30` are the
  share of the query's clicked notes found in the top 10 / in the top 30; a
  query whose clicked notes are all missing contributes 0. The depth is fixed
  at 30 whatever `--limit` says: the ranked lists are drawn at `--limit` but
  never shorter than 30 (a smaller `--limit` is raised to 30 for this mode,
  so a rank 11-30 click can still be seen), and a rank past 30 is a miss for
  both `MRR@30` and `R@30` — `--limit 10` and `--limit 100` report the same
  numbers. The JSON records both (`options.limit`, `options.depth`).
- `--session-until <iso>` ignores session files modified after an instant, so
  a number can be pinned to a fixed corpus instead of a growing directory.

Clicks are a biased signal and the docs say so: they were made on the results
of the engine at the time, so they favour that engine. They are a regression
floor, not a quality ceiling.

## Top-10 share (`--share`)

```bash
pnpm eval:search --vault /path/to/vault --queries queries.txt --share \
  --json /data/eval/share.json
```

For every query the harness takes the first 10 files of the ranked list, counts
each file once per query, and reports the largest count over the query set as a
share of queries. A high number means one note answers (almost) every query —
the ranking is degenerate whatever the averages say. The #96 research found one
1.7 MB note in 96.4% of the baseline's top-10s; the FTS5 prototype's
content-only ranking put the same number at 2.2%.

## RSS probe (`--rss`)

```bash
pnpm eval:search --vault /path/to/vault --rss 20 --queries queries.txt \
  --json /data/eval/rss.json
```

Runs N sequential searches in one process (sequential on purpose: concurrent
searches interleave allocations and make both latency and memory unreadable)
and samples, at the start, after every search, and after a forced GC:

- `rssMb` from `process.memoryUsage().rss`;
- `heapUsedMb`, `heapTotalMb`, `externalMb`, `arrayBuffersMb` from the same;
- `rssAnonMb` from `/proc/self/status` `RssAnon` (`null` off Linux) — the
  memory that is neither file mapping nor shared, i.e. what a leak costs;
- `rssFileMb`, `rssShmemMb`, `vmRssMb` from the same file, and the peak RSS
  from `process.resourceUsage().maxRSS`.

The forced-GC sample is the point of the probe, so the CLI re-executes itself
with `--expose-gc` when it is missing (run node yourself with
`--expose-gc` to skip the re-exec). Unlike the other record modes the probe
does **not** drop the search index: a probe measures steady state, and the cold
build's memory belongs to the build mode in #96 step 2, not to a search.

The probe searches with the SDK's default options, snippets included: a
consumer pays for snippets (`snippets` defaults to on, which is what pi-napkin
renders) and the #96 "today" column was measured that way. Every other mode
passes `snippets: false` because snippets cannot change a ranking. The
anonymous column here is `RssAnon`, which excludes file-backed pages; the
research's 251 MB is `smaps_rollup`'s `Anonymous`, a slightly wider counter
(it includes shared anonymous pages), so compare the two with that in mind.

## BEIR (`--beir`)

```bash
pnpm eval:search --beir /data/beir/scifact --beir-vault /data/beir/vault-scifact \
  --json /data/eval/scifact.json
```

Converts a downloaded BEIR dataset (SciFact, NFCorpus, FiQA-2018, ArguAna,
SCIDOCS — `corpus.jsonl`, `queries.jsonl`, `qrels/*.tsv`) into a vault and
scores it: one note per document named `<slug(title)>--<id>.md`, body
`# <title>` plus the abstract, so the title is reachable both by basename BM25
and by the content scan. Metrics use trec_eval conventions: nDCG@10 with linear
gain and `log2(rank+1)` discount (graded labels where the qrels are graded,
binary otherwise), R@100 over the judged relevant documents, MRR@10, and the
count of queries that returned nothing at all.

The converter refuses to overwrite a directory that is neither empty nor a
previous BEIR vault (it writes `.napkin/beir.json`), so re-runs are safe and a
typo cannot eat a real vault.

The data is not vendored: BEIR's README disclaims upstream provenance of the
mirrors, and the recommended five include non-commercial sources. The
`workflow_dispatch` workflow `.github/workflows/search-eval-beir.yml`
downloads SciFact and NFCorpus (~5 MB) at run time and uploads only scores.

Both ends treat the dataset name and the ids as untrusted, because they become
paths. The directory must be named after a dataset `beir.ts` lists in
`BEIR_DATASETS` (the converter refuses anything else), the workflow checks its
`datasets` input against the same list and builds the URL and the vault path
only from a validated name, every archive is fetched with
`curl --proto '=https'` and verified against a pinned sha256 before it is
unzipped (the mirror is not content-addressed), and a document id goes through
`sanitiseDocId` — separators and anything outside `[A-Za-z0-9._-]`
percent-encoded, runs of dots collapsed, leading dots dropped — with the
resolved note path asserted to stay inside the vault.

## Reproducing a run

The numbers below were taken on a copy of the maintainer's vault — never on the
live vault, which sessions and other agents write to, so its fingerprint moves
and every number with it. One process per mode, one mode at a time: two
searches over the same vault contend for its index and make both latency and
memory unreadable.

```bash
VAULT=/path/to/vault-copy ; Q=queries.txt
pnpm eval:search --vault "$VAULT" --clicks ~/.pi/agent/sessions \
  --clicks-direct-only --json clicks-direct.json
pnpm eval:search --vault "$VAULT" --clicks ~/.pi/agent/sessions \
  --json clicks-all.json
pnpm eval:search --vault "$VAULT" --queries "$Q" --share --json share.json
pnpm eval:search --vault "$VAULT" --rss 20 --queries "$Q" --json rss.json
pnpm eval:search --beir "$BEIR/scifact" --beir-vault "$V/scifact" \
  --json beir-scifact.json
pnpm eval:search --beir "$BEIR/nfcorpus" --beir-vault "$V/nfcorpus" \
  --json beir-nfcorpus.json
```

Every report carries the engine version and git sha, the vault fingerprint and
the options, so a number can be traced to the run that produced it. On a vault
of this size the click runs cost ~2.5 s per query (a few hundred queries), the
share run ~75 minutes for 1,728 queries, and the BEIR runs a couple of minutes
each. The session corpus keeps growing: `--session-until <iso>` pins it, and
each run prints the file and line counts it saw, so a later difference can be
explained instead of guessed at.

## Recorded numbers

Measured 2026-12-08 on a copy of the maintainer's vault (`/data/tmp/fts-research/vault`, 35,857 notes, fingerprint `sha256:45664a2c…`) with the engine at napkin 0.14.0. Every query ran at `--limit 30` with the vault's freshness window (0: walk on every search). The "#96 today" column is what the issue quotes from the research snapshot (`62a81ca`); "this run" is what the commands above print now.

| report | #96 today | this run | why it differs |
| --- | --- | --- | --- |
| click MRR@30 / R@10 / R@30, native calls only (the #96 rule) | 0.137 / 0.374 / 0.535 | **0.1378 / 0.3785 / 0.5433** | reproduced; the corpus grew (182 → 181 queries, 246 → 243 clicks, and two queries' click sets changed), which is the whole of the ±0.01 |
| same, native + codemode calls | — | **0.1936 / 0.5620 / 0.7025** (426 queries, 576 clicks) | informational, not comparable to the issue: a bigger, different query set (mined from 1,195 session files), which scores higher because a read after a codemode search is more often a read of a ranked result. Re-measured after each script's searches kept their own rendered results: the pre-fix attribution mined 581 clicks over 423 queries on the same corpus and scored 0.1812 / 0.5073 / 0.6334 |
| largest one-file share of top-10s | 96.4% | **96.4%** (1,665/1,728) | reproduced, and the same note holds it both times (a 1.7 MB project-history note; the run JSON names it) |
| RSS / anon / heapUsed after 20 searches | ~300 / 251 / 118 MB | **261.3 / 212.3 / 73.4 MB** | the engine, measured: the baseline commit reads 327 / 278 / 131 with the same probe minutes apart — see below |
| RSS growth, search 1 → 20 | +206 MB | +179.5 MB | |
| peak RSS over 20 searches | 394.7 MB | 342.7 MB | |
| search p50 | 2,322 ms | 1,980 ms | |
| SciFact nDCG@10 / R@100 | 0.345 / 0.590 | **0.3450 / 0.5903** | reproduced (MRR@10 0.3259, 0 empty results, 5,183 notes, p50 261 ms) |
| NFCorpus nDCG@10 / R@100 / empty results | 0.246 / 0.212 / 15 | **0.2454 / 0.2117 / 15** | within 0.0002 nDCG@10 and 0.0001 R@100: the same conversion, a different tie order in the fresh index |

**What each row was stamped with.** Every JSON records the harness HEAD it was written at (`napkin.gitSha`) and whether that tree was dirty (`napkin.gitDirty`), and the engine under test is whatever `src/` built there. `src/` has not changed since `57a2536` (`git diff 57a2536 -- src/` is empty), so every row measures that engine; the harness trees were not all clean, and the stamps differ per row. `clicks-direct`, `share-vault` and `rss-vault-snippets` are stamped `69b54fc4` with `gitDirty: true`; `beir-scifact` and `beir-nfcorpus` are stamped `69b54fc4`, clean; the repeats quoted in the RSS section are `rss-vault` at `57a2536`, also dirty; the native+codemode click row was re-measured at `0033fab` with a clean tree. So no row comes from a clean `57a2536` tree — the engine is that commit's, the harness is not — and a row re-measured later should be quoted with the stamp it carries rather than as a reproduction of the research's conditions.

Inputs, for anyone re-running: the native-shape click run saw 1,199 session files / 1,346,549 lines (549 searches, 264 in-window reads, 243 clicks over 181 queries); the both-shapes run saw 1,195 files / 1,345,249 lines (1,642 searches, 635 in-window reads, 576 clicks over 426 queries, 75 codemode calls whose query is not a literal, and 116 multi-search scripts whose output could not be split per search, so their searches share the parsed union); the share run covered the full 1,728-query set in ~75 minutes; the load average when the shared numbers were taken was 1.93/3.77/6.76 on 10 cores.

### On the RSS gap

The probe read 261.3 MB RSS / 212.3 MB anonymous / 73.4 MB heap after 20 searches (repeats: 276.0 / 228.8 / 77.3 and 273.0 / 224.0 / 78.3), against the issue's ~300 / 251 / 118. The gap is the engine, not the probe and not the options: snippets on and off differ by less than run-to-run noise, and every probe ran the same 20 queries on the same vault copy at freshness 0 through the same sync `Napkin.search`.

**Cross-check.** The research's own probe (`/data/tmp/fts-research/rss-probe.mjs`, same vault copy, same 20 queries, freshness 0) run against the baseline checkout reads, four minutes after the harness probe: **327.1 MB RSS / 277.8 MB anonymous / 131.4 MB heap / p50 2,175 ms** at `62a81ca`, against **261.3 / 212.3 / 73.4 / p50 1,980 ms** at `57a2536`. `process.memoryUsage().rss` and `heapUsed` are the same counters in both probes, so 327 vs 261 MB RSS and 131 vs 73 MB heap are like-for-like: the current engine holds ~66 MB less RSS and ~58 MB less heap over a 20-search run.

That drop is consistent with `#140` (async search, `21914d3`), the only change to the search path between the two commits: it refactored the sync scan and the snippet rendering this probe drives. This probe does not isolate a commit, so the honest statement is "the engine got leaner after the baseline, and #140 is the change that could have done it". `#134` (gray-matter's parse cache) is not a factor: search never parses frontmatter.

Two caveats on the column itself. The issue's 251 MB is `smaps_rollup`'s `Anonymous` while the harness reads `/proc/self/status` `RssAnon`, a slightly narrower counter (it excludes shared anonymous pages), so the anonymous figures are directional only; and the baseline-engine run today (327 MB) sits above the recorded 300 MB, i.e. the probe itself moves with machine load (load average was 5.6-6.8 on 10 cores during these runs).

For the #96 step 3 gate: measure on the gate machine and gate on the harness's numbers there (261-276 MB RSS, 212-229 MB anonymous, 73-78 MB heap today on this one). 300 / 251 / 118 is the historical snapshot, not a target that a leaner engine fails to meet.
