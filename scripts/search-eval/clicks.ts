/**
 * Click-query mining for the search eval harness (#141).
 *
 * A "click" is a note the agent opened right after a search: a `kb_search`
 * call followed by a `kb_read` of a note in the same session. There is no
 * qrels for the owner's vault, so clicks are the only relevance signal that
 * does not need a judge model, and they are what the #96 gates compare
 * against ("click MRR@30", design §8).
 *
 * ## Reading pi session logs
 *
 * Sessions are JSONL files under `~/.pi/agent/sessions` (one directory per
 * workspace, `*.jsonl` files). Each line is one
 * entry; the tool calls live in `type: "message"` entries with
 * `message.role === "assistant"` and a content block
 * `{type: "toolCall", id, name, arguments}`. The matching output is the next
 * `message.role === "toolResult"` entry with the same `toolCallId`, whose
 * content is a list of `{type: "text"}` blocks.
 *
 * Two call shapes exist in the corpus and both are mined:
 *
 *  - native tools: `{name: "kb_search", arguments: {query}}` and
 *    `{name: "kb_read", arguments: {file}}`;
 *  - codemode (#`codemode` tool): the script text in `arguments.code` holds
 *    `await tools.kb_search({query: "..."})` / `tools.kb_read({file: "..."})`
 *    and the call's own result carries the rendered output.
 *
 * The #96 research mined the native shape only (549 searches then); the
 * codemode shape is the majority today (1,052 more searches on the same
 * corpus). `directOnly: true` reproduces the research's click set exactly —
 * the recorded 0.137 MRR@30 — and is what the docs use for that row.
 *
 * ## Which read counts as a click
 *
 * `returnedOnly: false` (the research rule, and the default here) takes any
 * `kb_read` of a note that exists in the vault within `maxCalls` tool calls
 * of the search. `returnedOnly: true` is the stricter reading of #141 — the
 * read must be of a path the search itself rendered — and scores lower: on
 * the 2026-12-08 corpus only 154 of 270 post-search reads are of a rendered
 * path, because the agent also reads notes it already knows about.
 *
 * A read is resolved to a vault-relative path through the vault's own file
 * list (exact path, then any path suffix, then a unique basename), so reads
 * written as bare note names or absolute paths still match.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";

/** How many tool calls after a search a read still counts as its click. */
export const DEFAULT_CLICK_WINDOW = 4;

export interface SessionCall {
  name: string;
  /** Parsed `arguments` object; `null` when the call carried none. */
  args: Record<string, unknown> | null;
  /** Tool call id, used to find the result of a native `kb_search`. */
  id: string | null;
}

export interface MinedClick {
  query: string;
  /** Vault-relative paths, first-seen order, deduplicated. */
  files: string[];
}

export interface ClickMiningStats {
  sessionFiles: number;
  scannedLines: number;
  /** `kb_search` calls seen (including calls with no usable query). */
  searches: number;
  /** `kb_search` calls that produced a query. */
  queries: number;
  /** `kb_read` calls seen inside a click window. */
  reads: number;
  /** Distinct (query, note) click pairs. */
  clicks: number;
  /** Reads dropped because the path is not in the vault. */
  unresolvedReads: number;
  /** Codemode scripts whose `kb_search`/kb_read call had no literal argument. */
  unparsedCalls: number;
  /** Distinct queries with at least one click. */
  queriesWithClicks: number;
}

export interface ClickMiningResult {
  clicks: MinedClick[];
  stats: ClickMiningStats;
}

export interface ClickMiningOptions {
  /** Directory tree of pi session JSONL files. */
  sessionsDir: string;
  /** Vault-relative markdown paths, as `listFiles` returns them. */
  vaultFiles: string[];
  /** Mine native `kb_search`/`kb_read` calls only (the #96 research rule). */
  directOnly?: boolean;
  /** Only count a read when its note was in the search's rendered output. */
  returnedOnly?: boolean;
  /** Tool calls between a search and a read that still count as a click. */
  maxCalls?: number;
  /** Ignore session files modified after this instant (corpus pinning). */
  sessionUntil?: Date | null;
}

// ── Session files ────────────────────────────────────────────────

/** Every `.jsonl` file under `dir`, sorted, optionally cut at `until`. */
export function listSessionFiles(dir: string, until?: Date | null): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(full);
    }
  };
  walk(dir);
  const files = until
    ? out.filter((file) => fs.statSync(file).mtime <= until)
    : out;
  return files.sort();
}

/** Stream one JSONL file, skipping blank lines and unparseable rows. */
async function* jsonLines(file: string): AsyncGenerator<unknown> {
  const input = readline.createInterface({
    input: fs.createReadStream(file, { encoding: "utf-8" }),
    crlfDelay: Number.POSITIVE_INFINITY,
  });
  for await (const line of input) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      yield JSON.parse(trimmed);
    } catch {
      // A session truncated mid-write (pi appends) ends in a partial line.
    }
  }
}

// ── Tool calls ───────────────────────────────────────────────────

/** Recursively collect `{name, arguments}` blocks from message content. */
export function toolCalls(node: unknown): SessionCall[] {
  const out: SessionCall[] = [];
  const visit = (value: unknown): void => {
    if (value === null || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    const record = value as Record<string, unknown>;
    const name = record.name ?? record.toolName;
    if (typeof name === "string" && name.length > 0) {
      const raw = record.arguments ?? record.args ?? record.input;
      let args: Record<string, unknown> | null = null;
      if (typeof raw === "string") {
        try {
          const parsed: unknown = JSON.parse(raw);
          if (parsed !== null && typeof parsed === "object") {
            args = parsed as Record<string, unknown>;
          }
        } catch {
          args = null;
        }
      } else if (raw !== null && typeof raw === "object") {
        args = raw as Record<string, unknown>;
      }
      // A tool *definition* has a description/parameters sibling and is not a
      // call; sessions do not contain definitions, but the guard is cheap.
      if (record.description === undefined && record.parameters === undefined) {
        const id = typeof record.id === "string" ? record.id : null;
        out.push({ name, args, id });
      }
    }
    for (const nested of Object.values(record)) visit(nested);
  };
  visit(node);
  return out;
}

/** Read a `{...}` literal starting at `open`, respecting nested strings. */
function readObjectLiteral(source: string, open: number): string | null {
  let depth = 0;
  let quote = "";
  for (let i = open; i < source.length; i++) {
    const char = source[i];
    if (quote.length > 0) {
      if (char === "\\") {
        i++;
        continue;
      }
      if (char === quote) quote = "";
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      continue;
    }
    if (char === "{") depth++;
    else if (char === "}") {
      depth--;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  return null;
}

/** Unescape the handful of sequences a model writes into a JS string. */
function unescapeString(raw: string): string {
  return raw.replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)/g, (_all, seq) => {
    if (seq.length > 1 && seq[0] === "u") {
      return String.fromCharCode(Number.parseInt(seq.slice(1), 16));
    }
    if (seq.length > 1 && seq[0] === "x") {
      return String.fromCharCode(Number.parseInt(seq.slice(1), 16));
    }
    switch (seq) {
      case "n":
        return "\n";
      case "t":
        return "\t";
      case "r":
        return "\r";
      default:
        return seq;
    }
  });
}

/** First string literal assigned to `key` inside an object literal. */
export function objectStringField(literal: string, key: string): string | null {
  const re = new RegExp(`[{,]\\s*${key}\\s*:\\s*`, "g");
  const match = re.exec(literal);
  if (!match) return null;
  let i = match.index + match[0].length;
  const quote = literal[i];
  if (quote !== '"' && quote !== "'" && quote !== "`") return null;
  i++;
  let raw = "";
  for (; i < literal.length; i++) {
    const char = literal[i];
    if (char === "\\") {
      raw += char + (literal[i + 1] ?? "");
      i++;
      continue;
    }
    if (char === quote) return unescapeString(raw);
    raw += char;
  }
  return null;
}

/**
 * Calls a codemode script makes to `kb_search`/`kb_read`.
 *
 * The script is model-written, so this parses the literal call shape
 * (`tools.kb_search({query: "..."})`) and skips anything else rather than
 * evaluating it. Calls with no literal argument object are returned with
 * `args: null` so the caller can report them.
 */
export function nestedCalls(code: string): SessionCall[] {
  const out: SessionCall[] = [];
  const re = /(?:^|[^\w$])(?:tools\s*\.\s*)?(kb_search|kb_read)\s*\(/g;
  let match = re.exec(code);
  while (match !== null) {
    const name = match[1];
    const open = code.indexOf("{", re.lastIndex - 1);
    const literal = open >= 0 ? readObjectLiteral(code, open) : null;
    if (literal === null) {
      out.push({ name, args: null, id: null });
    } else if (name === "kb_search") {
      out.push({
        name,
        args: { query: objectStringField(literal, "query") ?? undefined },
        id: null,
      });
    } else {
      out.push({
        name,
        args: {
          file:
            objectStringField(literal, "file") ??
            objectStringField(literal, "path") ??
            undefined,
        },
        id: null,
      });
    }
    match = re.exec(code);
  }
  return out;
}

/**
 * Note paths rendered by a `kb_search` result: one `**vault/path.md**` line
 * per hit, in rank order, then indented snippets and a HINT line. Only the
 * bold header lines are paths.
 */
export function parseResultPaths(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const match = /^\*\*(.+?)\*\*$/.exec(line);
    const candidate = match?.[1].trim();
    if (candidate && candidate.length > 0) out.push(candidate);
  }
  return out;
}

// ── Vault resolution ─────────────────────────────────────────────

export interface VaultIndex {
  paths: Set<string>;
  /** basename without `.md`, lowercased; null when the name is ambiguous. */
  byBase: Map<string, string | null>;
}

export function buildVaultIndex(vaultFiles: string[]): VaultIndex {
  const paths = new Set<string>();
  const byBase = new Map<string, string | null>();
  for (const file of vaultFiles) {
    const normalized = file.replace(/\\/g, "/").replace(/^\.\//, "");
    paths.add(normalized);
    const base = path.basename(normalized, ".md").toLowerCase();
    byBase.set(base, byBase.has(base) ? null : normalized);
  }
  return { paths, byBase };
}

/** Trim a read argument down to the shape a session stores it in. */
function cleanReadArg(value: string): string {
  return value
    .trim()
    .replace(/^\[\[|\]\]$/g, "")
    .replace(/^\.?\//, "")
    .replace(/\\/g, "/");
}

/**
 * Resolve a `kb_read` argument to a vault-relative path: exact path, then
 * the longest path suffix that exists (absolute reads of the live vault),
 * then a unique basename (`kb_read some-note`).
 */
export function resolveVaultPath(
  readArg: string,
  index: VaultIndex,
): string | null {
  const cleaned = cleanReadArg(readArg);
  if (cleaned.length === 0) return null;
  if (index.paths.has(cleaned)) return cleaned;
  if (index.paths.has(`${cleaned}.md`)) return `${cleaned}.md`;
  for (let slash = cleaned.indexOf("/"); slash >= 0; ) {
    const suffix = cleaned.slice(slash + 1);
    if (index.paths.has(suffix)) return suffix;
    if (index.paths.has(`${suffix}.md`)) return `${suffix}.md`;
    slash = cleaned.indexOf("/", slash + 1);
  }
  const base = path.basename(cleaned).replace(/\.md$/i, "").toLowerCase();
  return index.byBase.get(base) ?? null;
}

/** True when a read argument names one of the rendered result paths. */
export function readMatchesReturned(
  readArg: string,
  returned: string[],
): string | null {
  const cleaned = cleanReadArg(readArg).toLowerCase();
  if (cleaned.length === 0) return null;
  const bare = !cleaned.includes("/");
  const base = path.basename(cleaned).replace(/\.md$/i, "");
  for (const file of returned) {
    const normalized = cleanReadArg(file);
    const lowered = normalized.toLowerCase();
    if (lowered === cleaned) return normalized;
    if (lowered === `${cleaned}.md`) return normalized;
    if (bare && path.basename(lowered).replace(/\.md$/i, "") === base) {
      return normalized;
    }
  }
  return null;
}

// ── Mining ───────────────────────────────────────────────────────

function assistantContent(entry: unknown): unknown | null {
  if (entry === null || typeof entry !== "object") return null;
  const record = entry as Record<string, unknown>;
  const message = record.message;
  if (message === null || typeof message !== "object") return null;
  const msg = message as Record<string, unknown>;
  if (msg.role !== "assistant") return null;
  return msg.content ?? null;
}

function toolResultText(entry: unknown): { id: string; text: string } | null {
  if (entry === null || typeof entry !== "object") return null;
  const message = (entry as Record<string, unknown>).message;
  if (message === null || typeof message !== "object") return null;
  const msg = message as Record<string, unknown>;
  if (msg.role !== "toolResult") return null;
  const id = typeof msg.toolCallId === "string" ? msg.toolCallId : null;
  if (id === null) return null;
  const blocks = Array.isArray(msg.content) ? msg.content : [];
  const text = blocks
    .map((block) => {
      if (block === null || typeof block !== "object") return "";
      const record = block as Record<string, unknown>;
      return typeof record.text === "string" ? record.text : "";
    })
    .filter((part) => part.length > 0)
    .join("\n");
  return { id, text };
}

/**
 * Mine clicks over a session corpus.
 *
 * Sequential per file, so memory stays bounded by one session's results; the
 * two passes (results, then calls) exist because a native `kb_search` result
 * follows the call that asked for it.
 */
export async function mineClicks(
  options: ClickMiningOptions,
): Promise<ClickMiningResult> {
  const window = options.maxCalls ?? DEFAULT_CLICK_WINDOW;
  const index = buildVaultIndex(options.vaultFiles);
  const files = listSessionFiles(options.sessionsDir, options.sessionUntil);

  const stats: ClickMiningStats = {
    sessionFiles: files.length,
    scannedLines: 0,
    searches: 0,
    queries: 0,
    reads: 0,
    clicks: 0,
    unresolvedReads: 0,
    unparsedCalls: 0,
    queriesWithClicks: 0,
  };
  const byQuery = new Map<string, Set<string>>();

  for (const file of files) {
    // Pass 1: toolCallId -> rendered result paths.
    const results = new Map<string, string[]>();
    for await (const entry of jsonLines(file)) {
      stats.scannedLines++;
      const result = toolResultText(entry);
      if (result !== null) {
        results.set(result.id, parseResultPaths(result.text));
      }
    }

    // Pass 2: calls in order, with the click window.
    let current: string | null = null;
    let since = 0;
    let returned: string[] = [];
    for await (const entry of jsonLines(file)) {
      const content = assistantContent(entry);
      if (content === null) continue;
      const calls: SessionCall[] = [];
      for (const call of toolCalls(content)) {
        if (call.name === "codemode") {
          const code =
            typeof call.args?.code === "string" ? call.args.code : null;
          if (code !== null && options.directOnly) {
            // The research's line-based extractor never saw a codemode call as
            // a tool call, so a codemode message neither reset nor advanced
            // its click window; keep that so `--clicks-direct-only`
            // reproduces its click set exactly.
            if (/kb_search|kb_read/.test(code)) continue;
          } else if (code !== null) {
            const nested = nestedCalls(code);
            if (nested.length > 0) {
              for (const inner of nested) {
                calls.push({ ...inner, id: call.id });
              }
              continue;
            }
          }
        }
        calls.push(call);
      }
      // A message with no tool call at all is pure prose: it says nothing
      // about the search, and the window counts tool calls only.
      if (calls.length === 0) continue;

      // The window advances once per message that carries tool calls and
      // neither a search nor a read, and once per read inside it — the
      // research's rule, kept so its click set reproduces exactly.
      let touched = false;
      for (const call of calls) {
        if (call.name === "kb_search") {
          touched = true;
          stats.searches++;
          const query = call.args?.query;
          if (typeof query !== "string" || query.trim().length === 0) {
            stats.unparsedCalls++;
            continue;
          }
          stats.queries++;
          current = query.trim();
          since = 0;
          returned = call.id ? (results.get(call.id) ?? []) : [];
          if (!byQuery.has(current)) byQuery.set(current, new Set());
          continue;
        }
        if (call.name === "kb_read") {
          touched = true;
          const read = call.args?.file ?? call.args?.path;
          // Outside a click window the read says nothing about a search.
          if (typeof read !== "string" || current === null || since >= window) {
            continue;
          }
          stats.reads++;
          since++;
          let file: string | null = null;
          if (options.returnedOnly) {
            file = readMatchesReturned(read, returned);
          } else {
            file = resolveVaultPath(read, index);
          }
          if (file === null) {
            stats.unresolvedReads++;
            continue;
          }
          const target = byQuery.get(current);
          if (target) target.add(file);
        }
      }
      if (!touched) since++;
    }
  }

  const clicks: MinedClick[] = [];
  for (const [query, set] of byQuery) {
    if (set.size === 0) continue;
    clicks.push({ query, files: [...set] });
  }
  stats.queriesWithClicks = clicks.length;
  stats.clicks = clicks.reduce((sum, entry) => sum + entry.files.length, 0);
  return { clicks, stats };
}

// ── Scoring ──────────────────────────────────────────────────────

export interface ClickQueryScore {
  query: string;
  files: string[];
  /** 1/(rank+1) of the best clicked file inside the top 30; 0 past it. */
  mrrAt30: number;
  /** Share of clicked files found in the top 10. */
  recallAt10: number;
  /** Share of clicked files found anywhere in the list (30 by default). */
  recallAt30: number;
  /** 1-based ranks of the clicked files, best first; 0 = not returned. */
  ranks: number[];
}

export interface ClickSummary {
  queries: number;
  clicks: number;
  mrrAt30: number;
  recallAt10: number;
  recallAt30: number;
  /** Queries whose clicked files came back at none of the returned ranks. */
  missed: number;
  perQuery: ClickQueryScore[];
}

/** Default list depth: the harness records 30 hits, the gates read 30. */
export const CLICK_DEPTH = 30;

/**
 * Score ranked lists against mined clicks.
 *
 * Mirrors the #96 research: per query, MRR@30 takes the best-ranked clicked
 * file, and the recall figures are the share of clicked files inside the
 * top 10 / the recorded list. A query with no clicked file in the list
 * contributes 0 to MRR (not 1/∞).
 */
export function scoreClicks(
  clicks: MinedClick[],
  lists: Map<string, string[]>,
  depth = CLICK_DEPTH,
): ClickSummary {
  const perQuery: ClickQueryScore[] = [];
  for (const { query, files } of clicks) {
    const list = lists.get(query) ?? [];
    const ranks = files.map((file) => {
      const index = list.indexOf(file);
      return index < 0 || index >= depth ? 0 : index + 1;
    });
    const found = ranks.filter((rank) => rank > 0).sort((a, b) => a - b);
    perQuery.push({
      query,
      files,
      mrrAt30: found.length > 0 ? 1 / found[0] : 0,
      recallAt10:
        files.length === 0
          ? 0
          : ranks.filter((rank) => rank > 0 && rank <= 10).length /
            files.length,
      recallAt30:
        files.length === 0
          ? 0
          : ranks.filter((rank) => rank > 0).length / files.length,
      ranks,
    });
  }
  const mean = (values: number[]): number =>
    values.length === 0
      ? 0
      : values.reduce((sum, value) => sum + value, 0) / values.length;
  return {
    queries: perQuery.length,
    clicks: clicks.reduce((sum, entry) => sum + entry.files.length, 0),
    mrrAt30: mean(perQuery.map((entry) => entry.mrrAt30)),
    recallAt10: mean(perQuery.map((entry) => entry.recallAt10)),
    recallAt30: mean(perQuery.map((entry) => entry.recallAt30)),
    missed: perQuery.filter((entry) => entry.mrrAt30 === 0).length,
    perQuery,
  };
}

/** Worst queries by MRR then query, for manual review. */
export function worstClickQueries(
  summary: ClickSummary,
  n = 10,
): ClickQueryScore[] {
  return [...summary.perQuery]
    .sort((a, b) => a.mrrAt30 - b.mrrAt30 || a.query.localeCompare(b.query))
    .slice(0, n);
}

export function formatClickSummary(summary: ClickSummary): string {
  return [
    "| metric | value |",
    "| --- | ---: |",
    `| queries with clicks | ${summary.queries} |`,
    `| clicks | ${summary.clicks} |`,
    `| MRR@30 | ${summary.mrrAt30.toFixed(4)} |`,
    `| R@10 | ${summary.recallAt10.toFixed(4)} |`,
    `| R@30 | ${summary.recallAt30.toFixed(4)} |`,
    `| queries with no clicked file returned | ${summary.missed} |`,
  ].join("\n");
}
