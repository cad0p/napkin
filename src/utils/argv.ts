/**
 * `napkin land --help <topic>` is `--explain <topic>` (#175).
 *
 * The distill fence (#171) allows the former; commander only knows the
 * latter. Rewriting the pair keeps `napkin land --help` alone native, so
 * the short help still works, and leaves every other argv untouched.
 */
export function rewriteLandHelpArgv(argv: readonly string[]): string[] {
  let subcommand = -1;
  for (let index = 2; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--vault") {
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    subcommand = index;
    break;
  }
  if (subcommand === -1 || argv[subcommand] !== "land") return [...argv];
  for (let index = subcommand + 1; index < argv.length - 1; index += 1) {
    if (argv[index] !== "--help" && argv[index] !== "-h") continue;
    const topic = argv[index + 1];
    if (!/^[a-z][a-z-]{0,31}$/.test(topic)) break;
    const rewritten = [...argv];
    rewritten.splice(index, 2, "--explain", topic);
    return rewritten;
  }
  return [...argv];
}
