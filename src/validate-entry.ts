import { findAncestorVault } from "./utils/vault.js";

/**
 * The slim '@cad0p/napkin/validate' entry: the frontmatter validator and
 * nothing else.
 *
 * pi-napkin's steering gate imports this on every session start, inside
 * pi, so the entry's static graph must stay small - the validator plus
 * the lazily-loaded gray-matter require. Re-exported from the package
 * root as well (§1 of #81 asked for the root export); this subpath
 * exists so the gate does not drag the SDK (search, bases, canvas,
 * sqlite) into a process that only wants to judge one note.
 */
export {
  assertValidNote,
  formatIssue,
  type NoteIssue,
  type NoteValidation,
  referencesOf,
  validateNote,
} from "./utils/note-validate.js";

/**
 * Re-exported for the gate's path predicate: "is this target inside a
 * napkin vault?" is the same read-only marker walk the rest of the
 * ecosystem uses.
 */
export { findAncestorVault };
