import { type AliasEntry, collectAliases } from "./core/aliases.js";
import {
  type BaseQueryResult,
  type BaseView,
  createBaseItem,
  getBaseViews,
  listBases,
  queryBaseFile,
  resolveBaseFile,
} from "./core/bases.js";
import {
  addBookmark,
  type Bookmark,
  flattenBookmarks,
  readBookmarks,
} from "./core/bookmarks.js";
import {
  addCanvasEdge,
  addCanvasNode,
  type Canvas,
  createCanvas,
  listCanvases,
  removeCanvasNode,
  resolveCanvas,
} from "./core/canvas.js";
import { getConfigValue, loadConfig, setConfigValue } from "./core/config.js";
import {
  appendFile,
  type CreateOptions,
  type CreateResult,
  createFile,
  type DeleteResult,
  deleteFile,
  type MoveResult,
  moveFile,
  prependFile,
  type ReadOptions,
  type ReadResult,
  readFile,
  renameFile,
} from "./core/crud.js";
import {
  appendDaily,
  ensureDaily,
  getDailyPath,
  prependDaily,
  readDaily,
} from "./core/daily.js";
import {
  type FileInfo,
  type FolderInfo,
  getFileInfoResolved,
  getFileList,
  getFolderInfo,
  getFolderList,
} from "./core/files.js";
import {
  type AddTemplateResult,
  addTemplate,
  getInitTemplates,
  type ScaffoldResult,
  scaffoldVault,
  type TemplateInfo,
} from "./core/init.js";
import {
  getBacklinks,
  getDeadends,
  getOrphans,
  getOutgoingLinks,
  getUnresolvedLinks,
} from "./core/links.js";
import { getOutline } from "./core/outline.js";
import type { VaultOverview } from "./core/overview.js";
import {
  collectProperties,
  readProperty,
  removeProperty,
  setProperty,
} from "./core/properties.js";
import {
  type PaginatedSearchResults,
  type SearchOptions,
  type SearchResult,
  searchVault,
  searchVaultPaginated,
} from "./core/search.js";
import {
  searchVaultAsync,
  searchVaultPaginatedAsync,
} from "./core/search-async.js";
import { collectTags, getTagInfo, type TagInfo } from "./core/tags.js";
import {
  collectTasks,
  filterTasks,
  showTask,
  type TaskShowResult,
  type TaskWithFile,
  updateTask,
} from "./core/tasks.js";
import {
  insertTemplate,
  listTemplates,
  readTemplate,
} from "./core/templates.js";
import { getVaultMetadata, type VaultMetadata } from "./core/vault.js";
import { getWordCount, type WordCount } from "./core/wordcount.js";
import { type OverviewOptions, overviewForVault } from "./overview-entry.js";
import { registerTemplate } from "./templates/index.js";
import type { VaultTemplate } from "./templates/types.js";
import { type Ignorer, loadIgnorer } from "./utils/ignore.js";
import type { Heading } from "./utils/markdown.js";
import { findVault, type VaultInfo } from "./utils/vault.js";

export interface NapkinOptions {
  /**
   * Freshness window for `search`/`searchPaginated` (and their async twins),
   * in milliseconds (#93). A long-lived consumer that searches in a loop
   * (per-call `new Napkin(cwd)`) can set this so repeat searches on an unchanged
   * vault skip the whole-vault stat walk — ~0.4 s per query on a 28.7k-note
   * vault, and the walk grows with the vault. Writes made through this
   * process are always seen (read-your-writes); writes from other processes
   * appear after at most one window.
   *
   * Omitted means "use the vault config" (`search.freshnessMs`, default 0 =
   * walk on every search). A per-call `search(q, { freshnessMs })` wins over
   * this.
   */
  searchFreshnessMs?: number;
  /**
   * Answer the first search of a process from the published generation and
   * walk the vault in a background child afterwards (#188).
   *
   * The freshness window alone does not help the first call: a fresh process
   * has no window yet, so the whole-vault stat walk lands on it — measured
   * 5.4-14.1 s on a 48.8k-note vault at load 13-32, against a 1.0-1.4 s query.
   * A long-lived host that cannot pause that long on a user's first query sets
   * this; the walk still happens, once per window, and its diff is in the
   * published generation for every later search. See
   * {@link SearchOptions.backgroundRefresh} for the bounded cost (a note
   * changed by another process appears from the NEXT search of the session).
   *
   * Async searches only — the sync path validates before answering.
   */
  backgroundRefresh?: boolean;
}

export class Napkin {
  readonly vault: VaultInfo;
  private readonly searchFreshnessMs: number | undefined;
  private readonly backgroundRefresh: boolean;

  constructor(path: string, opts?: NapkinOptions) {
    this.vault = findVault(path);
    this.searchFreshnessMs = opts?.searchFreshnessMs;
    this.backgroundRefresh = opts?.backgroundRefresh === true;
  }

  /** Per-call search options, with the instance defaults applied. */
  private searchOptions(opts?: SearchOptions): SearchOptions | undefined {
    if (this.searchFreshnessMs === undefined && !this.backgroundRefresh) {
      return opts;
    }
    return {
      ...opts,
      freshnessMs: opts?.freshnessMs ?? this.searchFreshnessMs,
      backgroundRefresh: opts?.backgroundRefresh ?? this.backgroundRefresh,
    };
  }

  /** Ignorer for this vault (memoized by fingerprint — cheap on repeat). */
  private ignorer(): Ignorer {
    return loadIgnorer(this.vault.contentPath, this.vault.configPath).ignorer;
  }

  // ── Vault ───────────────────────────────────────────────────────

  info(): VaultMetadata {
    return getVaultMetadata(this.vault);
  }

  overview(opts?: OverviewOptions): VaultOverview & { root: string } {
    // Shared with the @cad0p/napkin/overview entry (#123): one helper so the
    // two can never diverge.
    return overviewForVault(this.vault, opts);
  }

  // ── Search ──────────────────────────────────────────────────────

  /**
   * Search the vault, synchronously.
   *
   * With the FTS5 engine — the default since #96 step 3 — and no usable
   * index yet, this call BUILDS one first (in a heap-capped child, so the
   * host's memory is not at stake) and BLOCKS the event loop until that child
   * exits — ~14 s on a 36k-note vault, capped at 5 minutes (#149 r2 A5). A one-shot CLI has nothing to starve; a
   * long-lived host does, and should call {@link searchAsync} /
   * {@link searchPaginatedAsync}, which spawn the same child without holding
   * the loop (pi-napkin moves `kb_search` there in pi-napkin #187). Building
   * ahead of time with `napkin index build` keeps even this call short.
   */
  search(query: string, opts?: SearchOptions): SearchResult[] {
    return searchVault(
      this.vault.contentPath,
      this.vault.configPath,
      query,
      this.searchOptions(opts),
    );
  }

  searchPaginated(query: string, opts?: SearchOptions): PaginatedSearchResults {
    return searchVaultPaginated(
      this.vault.contentPath,
      this.vault.configPath,
      query,
      this.searchOptions(opts),
    );
  }

  /**
   * `search`, off the event loop (#102): the same query, the same results,
   * without holding the host's loop for the duration.
   *
   * A sync search on a 34k-note vault is ~2 s, and a long-lived host (the pi
   * extension's `kb_search`) pays it on a loop it shares with a TUI and a
   * model turn. This method reads the vault with `fs.promises` (bounded
   * concurrency), slices the CPU work and yields between slices, so timers
   * and sockets keep running while a search is in flight. It is the call a
   * long-lived host should make; the sync `search` stays for the CLI, where
   * a one-shot process has nothing to starve.
   *
   * Results are identical to `search` — same files, same order, same scores,
   * same snippets — including the order of exact score ties: both paths feed
   * the index and the term-frequency map in walk order. The freshness window
   * (#93) and read-your-writes behave the same, and the two methods may be
   * mixed freely in one process (they share the index store and the walk
   * timestamps).
   *
   * What is still synchronous: the index store's SQLite calls (`node:sqlite`
   * has no async driver). Reads are short indexed queries; a normal search
   * writes nothing; the one long synchronous step is a COLD build's write
   * transaction, which is atomic by design — see `core/search-async.ts` for
   * the full accounting. On a vault where the SQLite store cannot be used
   * (read-only or network cache dir), the whole-vault in-memory fallback
   * resolves synchronously and only its content scan is async.
   */
  async searchAsync(
    query: string,
    opts?: SearchOptions,
  ): Promise<SearchResult[]> {
    return searchVaultAsync(
      this.vault.contentPath,
      this.vault.configPath,
      query,
      this.searchOptions(opts),
    );
  }

  /**
   * `searchPaginated`, off the event loop (#102).
   *
   * Same paging contract as the sync method (page bounds, error text, total
   * count); this is the call `kb_search` should make.
   */
  async searchPaginatedAsync(
    query: string,
    opts?: SearchOptions,
  ): Promise<PaginatedSearchResults> {
    return searchVaultPaginatedAsync(
      this.vault.contentPath,
      this.vault.configPath,
      query,
      this.searchOptions(opts),
    );
  }

  // ── CRUD ────────────────────────────────────────────────────────

  read(file: string, opts?: ReadOptions): ReadResult {
    return readFile(this.vault.contentPath, file, opts, this.ignorer());
  }

  create(opts: CreateOptions): CreateResult {
    return createFile(this.vault, opts);
  }

  append(file: string, content: string, inline?: boolean): string {
    return appendFile(
      this.vault.contentPath,
      file,
      content,
      inline,
      this.ignorer(),
    );
  }

  prepend(file: string, content: string, inline?: boolean): string {
    return prependFile(
      this.vault.contentPath,
      file,
      content,
      inline,
      this.ignorer(),
    );
  }

  move(file: string, destination: string): MoveResult {
    return moveFile(this.vault.contentPath, file, destination, this.ignorer());
  }

  rename(file: string, newName: string): MoveResult {
    return renameFile(this.vault.contentPath, file, newName, this.ignorer());
  }

  delete(file: string, permanent?: boolean): DeleteResult {
    return deleteFile(this.vault.contentPath, file, permanent, this.ignorer());
  }

  // ── Files ───────────────────────────────────────────────────────

  fileInfo(file: string): FileInfo {
    return getFileInfoResolved(this.vault.contentPath, file, this.ignorer());
  }

  fileList(opts?: { folder?: string; ext?: string }): string[] {
    return getFileList(this.vault.contentPath, opts, this.ignorer());
  }

  folders(parentFolder?: string): string[] {
    return getFolderList(this.vault.contentPath, parentFolder, this.ignorer());
  }

  folderInfo(folderPath: string): FolderInfo {
    return getFolderInfo(this.vault.contentPath, folderPath, this.ignorer());
  }

  outline(file: string): Heading[] {
    return getOutline(this.vault.contentPath, file, this.ignorer());
  }

  wordcount(file: string): WordCount {
    return getWordCount(this.vault.contentPath, file, this.ignorer());
  }

  // ── Daily ───────────────────────────────────────────────────────

  dailyPath(date?: Date): string {
    return getDailyPath(this.vault.configPath, date);
  }

  dailyEnsure(): { path: string; created: boolean } {
    return ensureDaily(this.vault);
  }

  dailyRead(): { path: string; content: string } {
    return readDaily(this.vault);
  }

  dailyAppend(content: string, inline?: boolean): string {
    return appendDaily(this.vault, content, inline);
  }

  dailyPrepend(content: string, inline?: boolean): string {
    return prependDaily(this.vault, content, inline);
  }

  // ── Tags ────────────────────────────────────────────────────────

  tags(fileFilter?: string): {
    tagCounts: Map<string, number>;
    tagFiles: Map<string, string[]>;
  } {
    return collectTags(this.vault.contentPath, fileFilter, this.ignorer());
  }

  tagInfo(tagName: string): TagInfo {
    return getTagInfo(this.vault.contentPath, tagName, this.ignorer());
  }

  // ── Aliases ─────────────────────────────────────────────────────

  aliases(fileFilter?: string): AliasEntry[] {
    return collectAliases(this.vault.contentPath, fileFilter, this.ignorer());
  }

  // ── Properties ──────────────────────────────────────────────────

  properties(fileFilter?: string): Map<string, number> {
    return collectProperties(
      this.vault.contentPath,
      fileFilter,
      this.ignorer(),
    );
  }

  propertyGet(
    file: string,
    name: string,
  ): { property: string; value: unknown } {
    return readProperty(this.vault.contentPath, file, name, this.ignorer());
  }

  propertySet(
    file: string,
    name: string,
    value: string,
  ): { path: string; property: string; value: unknown } {
    return setProperty(
      this.vault.contentPath,
      file,
      name,
      value,
      this.ignorer(),
    );
  }

  propertyRemove(
    file: string,
    name: string,
  ): { path: string; removed: string } {
    return removeProperty(this.vault.contentPath, file, name, this.ignorer());
  }

  // ── Tasks ───────────────────────────────────────────────────────

  tasks(opts?: {
    file?: string;
    daily?: boolean;
    done?: boolean;
    todo?: boolean;
    status?: string;
  }): TaskWithFile[] {
    const all = collectTasks(this.vault, {
      file: opts?.file,
      daily: opts?.daily,
    });
    return filterTasks(all, {
      done: opts?.done,
      todo: opts?.todo,
      status: opts?.status,
    });
  }

  taskShow(
    file: string,
    line: number,
  ): { currentStatus: string; text: string } {
    return showTask(this.vault.contentPath, file, line);
  }

  taskUpdate(file: string, line: number, newStatus: string): TaskShowResult {
    return updateTask(this.vault.contentPath, file, line, newStatus);
  }

  // ── Links ───────────────────────────────────────────────────────

  linksOut(file: string): string[] {
    return getOutgoingLinks(this.vault.contentPath, file, this.ignorer());
  }

  linksBack(file: string): string[] {
    return getBacklinks(this.vault.contentPath, file, this.ignorer());
  }

  linksUnresolved(): [string, string[]][] {
    return getUnresolvedLinks(this.vault.contentPath, this.ignorer());
  }

  orphans(): string[] {
    return getOrphans(this.vault.contentPath, this.ignorer());
  }

  deadends(): string[] {
    return getDeadends(this.vault.contentPath, this.ignorer());
  }

  // ── Templates ───────────────────────────────────────────────────

  templates(): string[] {
    return listTemplates(this.vault);
  }

  templateRead(
    name: string,
    opts?: { resolve?: boolean; title?: string },
  ): { template: string; content: string } {
    return readTemplate(this.vault, name, opts);
  }

  templateInsert(
    templateName: string,
    file: string,
  ): { file: string; template: string; inserted: boolean } {
    return insertTemplate(this.vault, templateName, file);
  }

  // ── Bookmarks ───────────────────────────────────────────────────

  bookmarks(): Bookmark[] {
    const items = readBookmarks(this.vault.obsidianPath);
    return flattenBookmarks(items);
  }

  bookmarkAdd(entry: Bookmark): { added: Bookmark } {
    return addBookmark(this.vault.obsidianPath, entry);
  }

  // ── Config ──────────────────────────────────────────────────────

  config(): Record<string, unknown> {
    return loadConfig(this.vault.configPath) as unknown as Record<
      string,
      unknown
    >;
  }

  configGet(key: string): unknown {
    return getConfigValue(this.vault.configPath, key);
  }

  configSet(
    key: string,
    value: string,
  ): { config: Record<string, unknown>; parsed: unknown } {
    return setConfigValue(this.vault.configPath, key, value);
  }

  // ── Bases ───────────────────────────────────────────────────────

  bases(): string[] {
    return listBases(this.vault.contentPath, this.ignorer());
  }

  baseViews(opts: { file?: string; path?: string }): BaseView[] {
    const baseFile = resolveBaseFile(
      this.vault.contentPath,
      opts,
      this.ignorer(),
    );
    if (!baseFile) throw new Error("Base file not found");
    return getBaseViews(this.vault.contentPath, baseFile);
  }

  async baseQuery(
    opts: { file?: string; path?: string },
    viewName?: string,
  ): Promise<BaseQueryResult> {
    const baseFile = resolveBaseFile(
      this.vault.contentPath,
      opts,
      this.ignorer(),
    );
    if (!baseFile) throw new Error("Base file not found");
    return queryBaseFile(
      this.vault.contentPath,
      baseFile,
      viewName,
      this.ignorer(),
    );
  }

  baseCreate(opts: { name: string; path?: string; content?: string }): {
    path: string;
    created: boolean;
  } {
    return createBaseItem(this.vault.contentPath, opts);
  }

  // ── Canvas ──────────────────────────────────────────────────────

  canvases(): string[] {
    return listCanvases(this.vault.contentPath, this.ignorer());
  }

  canvasRead(file: string): { canvas: Canvas; filePath: string } {
    return resolveCanvas(this.vault.contentPath, file, this.ignorer());
  }

  canvasCreate(
    fileName: string,
    folder?: string,
  ): { path: string; created: boolean } {
    return createCanvas(this.vault.contentPath, fileName, folder);
  }

  canvasAddNode(
    file: string,
    opts: {
      type?: string;
      text?: string;
      noteFile?: string;
      subpath?: string;
      url?: string;
      label?: string;
      x?: string;
      y?: string;
      width?: string;
      height?: string;
      color?: string;
    },
  ): { id: string; type: string; added: boolean } {
    return addCanvasNode(this.vault.contentPath, file, opts, this.ignorer());
  }

  canvasAddEdge(
    file: string,
    opts: {
      from: string;
      to: string;
      fromSide?: string;
      toSide?: string;
      label?: string;
      color?: string;
    },
  ): { id: string; from: string; to: string; added: boolean } {
    return addCanvasEdge(this.vault.contentPath, file, opts, this.ignorer());
  }

  canvasRemoveNode(
    file: string,
    nodeId: string,
  ): { id: string; removed: boolean } {
    return removeCanvasNode(
      this.vault.contentPath,
      file,
      nodeId,
      this.ignorer(),
    );
  }

  // ── Init (static) ──────────────────────────────────────────────

  static scaffold(path: string, opts?: { template?: string }): ScaffoldResult {
    return scaffoldVault(path, opts?.template);
  }

  static vaultTemplates(): TemplateInfo[] {
    return getInitTemplates();
  }

  static registerTemplate(template: VaultTemplate): void {
    registerTemplate(template);
  }

  static addTemplate(path: string, template: string): AddTemplateResult {
    return addTemplate(path, template);
  }
}
