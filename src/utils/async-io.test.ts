import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  acquireReadBudget,
  DEFAULT_READ_BUDGET_BYTES,
  DEFAULT_READ_BUDGET_FILES,
  growReadBudget,
  mapBounded,
  peakInFlightBytes,
  READ_BUDGET_ENV,
  type ReadPermit,
  readBudgetStateForTests,
  readFileWithBudget,
  readFileWithIndexedSize,
  releaseReadBudget,
  resetReadBudgetForTests,
} from "./async-io.js";

/**
 * The process-wide note-read budget (#140, F3).
 *
 * The async batch was bounded by files, not bytes, so 64 notes of 6 MB were
 * 384 MB resident. These cases pin the admission rules directly: the byte and
 * file caps, one-oversize-note-alone, strict FIFO, the env override, and that
 * a note's permit is held until its consumer is done with the text.
 */

const MiB = 1024 * 1024;
const tmpDirs: string[] = [];

afterEach(() => {
  delete process.env[READ_BUDGET_ENV];
  resetReadBudgetForTests();
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** A permit promise plus a flag, so a test can see whether it was granted. */
function request(bytes: number) {
  const state = {
    granted: false,
    permit: undefined as undefined | { bytes: number; released: boolean },
  };
  const promise = acquireReadBudget(bytes).then((permit) => {
    state.granted = true;
    state.permit = permit;
    return permit;
  });
  return { state, promise };
}

/** The permit a request resolved with, or a loud failure. */
function granted(request: { state: { permit?: ReadPermit } }): ReadPermit {
  if (request.state.permit === undefined) throw new Error("permit not granted");
  return request.state.permit;
}

/** The permit a labelled waiter was admitted with, or a loud failure. */
function permitOf(permits: Map<string, ReadPermit>, label: string): ReadPermit {
  const permit = permits.get(label);
  if (permit === undefined) throw new Error(`${label} not admitted`);
  return permit;
}

/** Give the microtask queue and the budget's drain a turn. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

const HUNG = Symbol("hung");

/**
 * Await `promise` but give up after `ms`: the R2-1 regressions HANG the
 * process-wide budget instead of rejecting, so the assertion has to be one a
 * reverted fix fails with a readable message rather than a test timeout.
 */
function within<T>(promise: Promise<T>, ms = 3000): Promise<T | typeof HUNG> {
  return Promise.race([
    promise,
    new Promise<typeof HUNG>((resolve) =>
      setTimeout(() => resolve(HUNG), ms).unref(),
    ),
  ]);
}

/** A temp dir for notes on disk. */
function noteDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-budget-"));
  tmpDirs.push(dir);
  return dir;
}

/** Write one note of `bytes` bytes and return its path. */
function note(dir: string, name: string, body: string): string {
  const full = path.join(dir, name);
  fs.writeFileSync(full, body);
  return full;
}

describe("ReadBudget (#140)", () => {
  test("never admits more than the byte and file budget", async () => {
    const held = Array.from({ length: 6 }, () => request(5 * MiB));
    await settle();

    const state = readBudgetStateForTests();
    expect(state.maxBytes).toBe(DEFAULT_READ_BUDGET_BYTES);
    expect(state.maxFiles).toBe(DEFAULT_READ_BUDGET_FILES);
    expect(state.bytes).toBeLessThanOrEqual(DEFAULT_READ_BUDGET_BYTES);
    expect(state.files).toBeLessThanOrEqual(DEFAULT_READ_BUDGET_FILES);
    // 3 x 5 MiB fit under 16 MiB; the fourth waits.
    expect(held.filter((h) => h.state.granted)).toHaveLength(3);
    expect(peakInFlightBytes()).toBe(15 * MiB);

    releaseReadBudget(granted(held[0]));
    await settle();
    expect(held[3].state.granted).toBe(true);
    expect(readBudgetStateForTests().bytes).toBeLessThanOrEqual(
      DEFAULT_READ_BUDGET_BYTES,
    );

    // Drain the queue one permit at a time: each release admits the next
    // waiter, whose permit only exists after the granting microtask runs.
    for (const h of held) {
      if (!h.state.granted) await settle();
      releaseReadBudget(granted(h));
      await settle();
    }
    expect(readBudgetStateForTests().bytes).toBe(0);
    expect(readBudgetStateForTests().files).toBe(0);
  });

  test("a note larger than the budget is admitted alone", async () => {
    const small = request(1 * MiB);
    const oversize = request(20 * MiB);
    const queued = request(1 * MiB);
    await settle();

    expect(small.state.granted).toBe(true);
    // Neither the oversize note nor the smaller one behind it may run while
    // anything else is resident: FIFO, and the big one needs the whole budget.
    expect(oversize.state.granted).toBe(false);
    expect(queued.state.granted).toBe(false);

    releaseReadBudget(granted(small));
    await settle();
    expect(oversize.state.granted).toBe(true);
    expect(readBudgetStateForTests()).toMatchObject({
      bytes: 20 * MiB,
      files: 1,
    });
    // Admitted alone: nothing else joins it.
    expect(queued.state.granted).toBe(false);

    releaseReadBudget(granted(oversize));
    await settle();
    expect(queued.state.granted).toBe(true);
    expect(peakInFlightBytes()).toBe(20 * MiB);

    releaseReadBudget(granted(queued));
  });

  test("waiters are admitted strictly first-in, first-out", async () => {
    // Fill the whole budget: every later 8 MiB request must wait.
    const first = await acquireReadBudget(16 * MiB);
    const order: string[] = [];
    const permits = new Map<string, ReadPermit>();
    // 9 MiB per waiter: only one fits beside the 16 MiB first permit, and
    // only one fits after each release — so the queue order is visible.
    const wait = (label: string) =>
      acquireReadBudget(9 * MiB).then((permit) => {
        order.push(label);
        permits.set(label, permit);
      });
    const a = wait("a");
    const b = wait("b");
    const c = wait("c");
    await settle();
    expect(order).toEqual([]);

    releaseReadBudget(first);
    await settle();
    expect(order).toEqual(["a"]);
    expect(readBudgetStateForTests().bytes).toBe(9 * MiB);

    // Release a's permit: b, not c, must be next.
    releaseReadBudget(permitOf(permits, "a"));
    await settle();
    expect(order).toEqual(["a", "b"]);

    releaseReadBudget(permitOf(permits, "b"));
    await settle();
    expect(order).toEqual(["a", "b", "c"]);

    releaseReadBudget(permitOf(permits, "c"));
    await Promise.all([a, b, c]);
    expect(readBudgetStateForTests().bytes).toBe(0);
  });

  test("the env override sets the byte budget, invalid values fall back", () => {
    process.env[READ_BUDGET_ENV] = "4";
    resetReadBudgetForTests();
    expect(readBudgetStateForTests().maxBytes).toBe(4 * MiB);

    process.env[READ_BUDGET_ENV] = "0.5";
    resetReadBudgetForTests();
    expect(readBudgetStateForTests().maxBytes).toBe(MiB / 2);

    for (const invalid of ["nope", "0", "-3", "", "Infinity"]) {
      process.env[READ_BUDGET_ENV] = invalid;
      resetReadBudgetForTests();
      expect(readBudgetStateForTests().maxBytes).toBe(
        DEFAULT_READ_BUDGET_BYTES,
      );
    }
  });

  test("a note is charged from its own stat and released after the consumer", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-budget-"));
    tmpDirs.push(dir);
    const file = path.join(dir, "note.md");
    const body = "x".repeat(1.5 * MiB);
    fs.writeFileSync(file, body);

    let seen: { bytes: number; files: number } | undefined;
    let noteSize = 0;
    const content = await readFileWithBudget(file, ({ content, size }) => {
      noteSize = size;
      seen = readBudgetStateForTests();
      expect(content).toHaveLength(body.length);
      return content.length;
    });
    expect(content).toBe(body.length);
    expect(noteSize).toBe(body.length);
    // The permit is held while the caller counts/renders the note, not just
    // while the read is in flight.
    expect(seen?.bytes).toBe(body.length);
    expect(seen?.files).toBe(1);
    expect(readBudgetStateForTests().bytes).toBe(0);
    expect(peakInFlightBytes()).toBe(body.length);

    // A consumer that throws still releases the permit.
    await expect(
      readFileWithBudget(file, () => {
        throw new Error("consumer failed");
      }),
    ).rejects.toThrow("consumer failed");
    expect(readBudgetStateForTests().bytes).toBe(0);

    // A vanished note rejects without charging anything.
    fs.rmSync(file);
    await expect(readFileWithBudget(file, () => undefined)).rejects.toThrow();
    expect(readBudgetStateForTests().bytes).toBe(0);
  });
});

/**
 * The indexed-size read path tops a grown note up (#140, R2-1).
 *
 * It used to take a SECOND permit for the growth while holding the first, and
 * that deadlocks: an oversize growth is admitted only on an empty budget, the
 * holder makes that impossible, and FIFO parks every later search behind it.
 * The top-up is accounting-only now. Every case here hangs without the fix,
 * so each one is bounded by `within` and every one ends at {bytes: 0,
 * files: 0}.
 */
describe("ReadBudget top-ups (#140, R2-1)", () => {
  test("a note grown past the whole budget resolves", async () => {
    process.env[READ_BUDGET_ENV] = "1";
    resetReadBudgetForTests();
    const dir = noteDir();
    // 2 MiB on disk, admitted at the 100 bytes the index still claims.
    const file = note(dir, "grown.md", "a".repeat(2 * MiB));

    let seen: { bytes: number; files: number } | undefined;
    const read = await within(
      readFileWithIndexedSize(file, 100, (content) => {
        seen = readBudgetStateForTests();
        expect(content).toHaveLength(2 * MiB);
        return content.length;
      }),
    );

    expect(read).not.toBe(HUNG);
    expect(read).toBe(2 * MiB);
    // Charged what it really occupies, on the permit it already held.
    expect(seen?.bytes).toBe(2 * MiB);
    expect(seen?.files).toBe(1);
    expect(readBudgetStateForTests()).toMatchObject({ bytes: 0, files: 0 });
  });

  test("two grown notes resolve together", async () => {
    process.env[READ_BUDGET_ENV] = "4";
    resetReadBudgetForTests();
    const dir = noteDir();
    // Both admitted at 2 MiB (the budget holds both), both 3 MiB on disk:
    // each top-up needs 1 MiB, which neither can get while the other holds.
    const a = note(dir, "grow-a.md", "a".repeat(3 * MiB));
    const b = note(dir, "grow-b.md", "b".repeat(3 * MiB));

    const both = await within(
      Promise.all([
        readFileWithIndexedSize(a, 2 * MiB, (content) => content.length),
        readFileWithIndexedSize(b, 2 * MiB, (content) => content.length),
      ]),
    );

    expect(both).not.toBe(HUNG);
    expect(both).toEqual([3 * MiB, 3 * MiB]);
    expect(readBudgetStateForTests()).toMatchObject({ bytes: 0, files: 0 });
  });

  test("a grown note resolves while an oversize read waits", async () => {
    process.env[READ_BUDGET_ENV] = "1";
    resetReadBudgetForTests();
    const dir = noteDir();
    const grown = note(dir, "grown-small.md", "c".repeat(600));

    // The grown read takes its 100-byte permit FIRST (the counters are
    // charged synchronously), then an oversize read (2 MiB: admitted only on
    // an empty budget) parks at the head of the queue while that permit is
    // held. The read comes back 600 bytes: taking a second permit for the
    // 500-byte growth queues behind the oversize waiter, which is waiting for
    // the first permit to go away — a permanent hang, FIFO-parked in front of
    // every later search in the process.
    const read = readFileWithIndexedSize(grown, 100, (c) => c.length);
    const oversizeWait = acquireReadBudget(2 * MiB);
    // Nothing may leave this promise unobserved if the test fails early.
    void oversizeWait.catch(() => {});

    const got = await within(read);
    expect(got).not.toBe(HUNG);
    expect(got).toBe(600);
    // The grown note's permit went back, so the oversize waiter runs alone.
    const oversize = await oversizeWait;
    expect(oversize.bytes).toBe(2 * MiB);
    releaseReadBudget(oversize);
    expect(readBudgetStateForTests()).toMatchObject({ bytes: 0, files: 0 });
  });

  test("the top-up is charged in UTF-8 bytes, not code units", async () => {
    process.env[READ_BUDGET_ENV] = "1";
    resetReadBudgetForTests();
    const dir = noteDir();
    // 1000 characters, 2000 bytes: code units would charge half.
    const body = "è".repeat(1000);
    const file = note(dir, "multibyte.md", body);
    expect(Buffer.byteLength(body, "utf8")).toBe(2000);

    let seen: { bytes: number; files: number } | undefined;
    await readFileWithIndexedSize(file, 100, () => {
      seen = readBudgetStateForTests();
    });
    expect(seen?.bytes).toBe(2000);
    expect(readBudgetStateForTests()).toMatchObject({ bytes: 0, files: 0 });
  });
});

describe("ReadBudget reset (#140, R2-4)", () => {
  test("drops waiters with a rejection and never goes negative afterwards", async () => {
    // A full budget, so the next request has to queue.
    const first = await acquireReadBudget(16 * MiB);
    const queued = acquireReadBudget(1);
    await settle();

    resetReadBudgetForTests();
    // Settled, not dropped: an awaiting reader must not wait forever.
    await expect(within(queued, 1000)).rejects.toThrow("read budget was reset");
    expect(readBudgetStateForTests()).toMatchObject({ bytes: 0, files: 0 });

    // A permit from before the reset is stale: releasing it (or growing it)
    // must not drive this generation's counters below zero.
    releaseReadBudget(first);
    expect(readBudgetStateForTests()).toMatchObject({ bytes: 0, files: 0 });
    growReadBudget(first, 8 * MiB);
    expect(readBudgetStateForTests()).toMatchObject({ bytes: 0, files: 0 });

    // And the budget still works: admit, grow, release.
    const fresh = await acquireReadBudget(100);
    growReadBudget(fresh, 50);
    expect(readBudgetStateForTests()).toMatchObject({ bytes: 150, files: 1 });
    releaseReadBudget(fresh);
    expect(readBudgetStateForTests()).toMatchObject({ bytes: 0, files: 0 });
  });
});

describe("mapBounded (#140, R2-7)", () => {
  test("keeps input order", async () => {
    const out = await mapBounded([3, 1, 2], 2, async (n) => {
      await new Promise((resolve) => setTimeout(resolve, n));
      return n * 2;
    });
    expect(out).toEqual([6, 2, 4]);
  });

  test("stops starting work and drains in-flight siblings before rejecting", async () => {
    const started: number[] = [];
    let inFlight = 0;
    const boom = new Error("boom");
    const run = mapBounded([0, 1, 2, 3, 4, 5, 6, 7], 2, async (item) => {
      started.push(item);
      inFlight += 1;
      try {
        if (item === 0) throw boom;
        // A sibling still working while the first item rejects.
        await new Promise((resolve) => setTimeout(resolve, 30));
        return item;
      } finally {
        inFlight -= 1;
      }
    });

    await expect(run).rejects.toThrow("boom");
    // The rejection waited for the sibling: nothing is still touching the
    // store (or holding a permit) when the caller releases it.
    expect(inFlight).toBe(0);
    // And no new item was started after the failure.
    expect(started).toHaveLength(2);
  });
});
