/**
 * A land that cannot proceed for a reason that is not a per-path conflict:
 * bad arguments, a git too old for the attributes a read needs, or a filter
 * configuration git cannot name. It carries its own remedy in the message and
 * the CLI maps it to the user-error exit code (never the internal-error one).
 *
 * Lives in its own module because the git plumbing (`utils/git.ts`) raises it
 * too: an attribute or filter error must read as a land refusal, never as a
 * bare `Error` with no `--continue` and no advice.
 */
export class LandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LandError";
  }
}
