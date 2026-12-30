const SWITCH = /^--(no-)?(wait|json|fresh|local|generate-title)$/;
// The words Effect's CLI parser accepts as a Boolean flag's value.
const BOOLEAN_WORD = /^(?:true|yes|on|1|y|false|no|off|0|n)$/;
// As in Effect's lexer: "-", "- item", "--two words" and negative numbers are words, not flags.
const FLAG = /^(?:--|-(?!-))[^\s=]+(?:=|$)/;
const NEGATIVE_NUMBER = /^-(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const isFlag = (arg: string) => FLAG.test(arg) && !NEGATIVE_NUMBER.test(arg);

/**
 * Effect reads a word like "yes" or "no" after a bare switch as the switch's value, so
 * `thread send <id> --wait yes` has no message. When the message is missing and one switch took
 * such a word, this gives the word back. Every other command line stays as typed.
 */
export function threadMessageArgs(args: ReadonlyArray<string>): ReadonlyArray<string> {
  const start = args.findIndex(
    (arg, index) => arg === "thread" && /^(?:start|send)$/.test(args[index + 1] ?? ""),
  );
  if (start === -1) return args;
  let operands = 0;
  const taken: Array<number> = [];
  for (let index = start + 2; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") {
      operands += args.length - index - 1;
      break;
    }
    if (!isFlag(arg)) {
      operands += 1;
      continue;
    }
    const next = args[index + 1];
    if (!arg.startsWith("--") || arg.includes("=") || next === undefined) continue;
    if (!SWITCH.test(arg)) {
      // Any other flag takes the next word as its value.
      if (!isFlag(next)) index += 1;
    } else if (BOOLEAN_WORD.test(next)) {
      taken.push(index);
      index += 1;
    }
  }
  const [at] = taken;
  if (operands !== 1 || at === undefined || taken.length > 1) return args;
  const bare = args[at]!.replace(SWITCH, (_, no, name) => `--${name}=${no === undefined}`);
  return args.with(at, bare);
}
