import type { OverviewProblem } from "../core/overview.js";
import { Napkin } from "../sdk.js";
import {
  bold,
  dim,
  type OutputOptions,
  output,
  warn,
} from "../utils/output.js";

const PROBLEMS: Record<OverviewProblem["state"], string> = {
  rebuilt: "The overview's database was unusable and has been rebuilt",
  outdated:
    "Another process holds the overview's database: this is the last saved overview",
  unsaved:
    "The overview's database can't be written, so each change builds it all again",
};

export async function overview(
  opts: OutputOptions & {
    vault?: string;
    depth?: string;
    keywords?: string;
    collapse?: boolean;
    collapseDepth?: number;
    maxRows?: number;
  },
) {
  const n = new Napkin(opts.vault || process.cwd());
  const result = n.overview({
    depth: opts.depth ? Number.parseInt(opts.depth, 10) : undefined,
    keywords: opts.keywords ? Number.parseInt(opts.keywords, 10) : undefined,
    ...(opts.collapse === false ? { collapse: false } : {}),
    collapseDepth: opts.collapseDepth,
    maxRows: opts.maxRows,
  });

  for (const w of result.warnings ?? []) {
    warn(w);
  }
  if (result.problem) {
    const { state, reason } = result.problem;
    warn(`${PROBLEMS[state]} (${reason})`);
  }

  output(opts, {
    json: () => result,
    human: () => {
      console.log(
        dim("WORKFLOW: overview (you are here) → search <query> → read <file>"),
      );
      console.log("");
      console.log(
        dim(`Vault root: ${result.root} (napkin vault --json | jq -r .path)`),
      );
      console.log("");
      if (result.context) {
        console.log(bold("CONTEXT"));
        console.log(result.context);
        console.log("");
      }
      if (result.overview.length === 0) {
        console.log("Empty vault");
        return;
      }
      for (const f of result.overview) {
        const collapsedNote = f.collapsedFolders
          ? dim(` (+${f.collapsedFolders} similar subfolders)`)
          : "";
        console.log(bold(f.path === "/" ? "./" : `${f.path}/`) + collapsedNote);
        if (f.keywords.length > 0) {
          console.log(`  ${dim("keywords:")} ${f.keywords.join(", ")}`);
        }
        if (f.tags.length > 0) {
          console.log(
            `  ${dim("tags:")} ${f.tags.map((t) => `#${t}`).join(", ")}`,
          );
        }
        console.log(`  ${dim("notes:")} ${f.notes}`);
      }
      console.log("");
      if (result.truncated) {
        console.log(
          dim(
            `... ${result.truncated.rows} more folders (${result.truncated.notes} notes) - use search <query> for the full map`,
          ),
        );
      }
      console.log(
        dim(
          "HINT: Use napkin search <query> to find specific content. Use napkin read <file> to open a file.",
        ),
      );
    },
  });
}
