import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  acquireReadBudget,
  DEFAULT_READ_BUDGET_BYTES,
  DEFAULT_READ_BUDGET_FILES,
  peakInFlightBytes,
  READ_BUDGET_ENV,
  type ReadPermit,
  readBudgetStateForTests,
  readFileWithBudget,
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
