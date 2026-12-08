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
- **Window.** A read counts as the click of the search before it when at most
  `--clicks-window` (default 4) tool calls separate them, and a later search
  resets the window.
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
  share of the query's clicked notes found in the top 10 / the recorded list
  (30 by default); a query whose clicked notes are all missing contributes 0.
  The harness draws the ranked lists at `--limit` (minimum 30), so `R@30` is
  really "inside the recorded list".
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
