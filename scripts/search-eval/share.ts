/**
 * Concentration of a corpus's top-10 lists (#141).
 *
 * Today's ranking favours long notes, so one note can sit in almost every
 * top-10: the #96 research found a single 1.7 MB note in 96.4% of the
 * baseline's top-10s. That number is a quality gate in its own right — a
 * ranking that returns the same note for every query is useless even when
 * its click recall looks flat — and it costs one pass over a recorded run.
 */

export interface ShareEntry {
  file: string;
  /** Queries whose top-k contains this file. */
  count: number;
  /** count / queries. */
  share: number;
}

export interface TopShareSummary {
  /** Depth of each ranked list that counts (10 for the #96 gate). */
  topK: number;
  queries: number;
  /** The file holding the largest share of top-k lists. */
  max: ShareEntry | null;
  /** The heaviest files, most frequent first. */
  files: ShareEntry[];
}

/**
 * Frequency of each file across the first `topK` entries of every list.
 *
 * A file is counted once per query even if a malformed list repeats it, so
 * `share` is a share of queries. An empty corpus has no max.
 */
export function topShare(
  lists: string[][],
  topK = 10,
  limit = 10,
): TopShareSummary {
  const counts = new Map<string, number>();
  for (const list of lists) {
    const seen = new Set<string>();
    for (const file of list.slice(0, topK)) {
      if (seen.has(file)) continue;
      seen.add(file);
      counts.set(file, (counts.get(file) ?? 0) + 1);
    }
  }
  const queries = lists.length;
  const files: ShareEntry[] = [...counts]
    .map(([file, count]) => ({
      file,
      count,
      share: queries === 0 ? 0 : count / queries,
    }))
    .sort((a, b) => b.count - a.count || a.file.localeCompare(b.file))
    .slice(0, limit);
  return { topK, queries, max: files[0] ?? null, files };
}

/** Markdown table of the heaviest files under a share summary. */
export function formatShareReport(summary: TopShareSummary): string {
  const lines = [
    `top-${summary.topK} share over ${summary.queries} queries`,
    "",
    "| share | queries | file |",
    "| ---: | ---: | --- |",
  ];
  for (const entry of summary.files) {
    lines.push(
      `| ${(entry.share * 100).toFixed(1)}% | ${entry.count} | ${entry.file} |`,
    );
  }
  if (summary.max) {
    lines.push(
      "",
      `largest one-file share of top-${summary.topK} lists: ${(summary.max.share * 100).toFixed(1)}% (${summary.max.file}, ${summary.max.count}/${summary.queries})`,
    );
  }
  return lines.join("\n");
}
