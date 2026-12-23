const SHELL = /(?:^|[\\/])(?:(?:ba|z|da)?sh|pwsh|powershell)(?:\.exe)?$/i;
const SHELL_SCRIPT_FLAG = /^-\w*c$|^-command$/i;
const BRANCH_CREATING_FLAGS = new Set(["-b", "-B", "-c", "-C", "--create", "--force-create"]);

const mentionsSwitch = (word: string) => word.includes("checkout") || word.includes("switch");

/**
 * The words of each simple command in a shell script, or null when the script uses anything
 * whose effect cannot be read off the text: expansions, substitutions, here-documents, groups,
 * escapes, comments or an open quote. Quoted text stays inside its word.
 */
function simpleCommands(script: string): ReadonlyArray<ReadonlyArray<string>> | null {
  const commands: Array<Array<string>> = [[]];
  let word: string | null = null;
  let redirectTarget = false;
  const endWord = () => {
    if (word === null) return;
    if (redirectTarget) redirectTarget = false;
    else commands.at(-1)!.push(word);
    word = null;
  };
  for (let index = 0; index < script.length; index++) {
    const character = script[index]!;
    if (character === "'" || character === '"') {
      const close = script.indexOf(character, index + 1);
      if (close === -1) return null;
      const quoted = script.slice(index + 1, close);
      if (character === '"' && /[$`\\]/.test(quoted)) return null;
      word = (word ?? "") + quoted;
      index = close;
    } else if (character === " " || character === "\t" || character === "\r") {
      endWord();
    } else if (character === "\n" || character === ";" || character === "|" || character === "&") {
      endWord();
      commands.push([]);
    } else if (character === ">" || character === "<") {
      if (script[index + 1] === "<" || script[index + 1] === "(") return null;
      if (word !== null && /^\d+$/.test(word)) word = null;
      else endWord();
      while (script[index + 1] === ">" || script[index + 1] === "&") index++;
      redirectTarget = true;
    } else if ("$`\\(){}#".includes(character)) {
      return null;
    } else {
      word = (word ?? "") + character;
    }
  }
  endWord();
  return commands;
}

interface Checkout {
  /** The branch the commands read so far leave the folder on, or null when that is unknown. */
  branch: string | null;
  /** A `cd` moved away from the folder, so a later git command may act on another repository. */
  elsewhere: boolean;
}

function readScript(script: string, cwd: string, checkout: Checkout, depth: number): void {
  const commands = depth > 1 ? null : simpleCommands(script);
  if (commands === null) {
    checkout.branch = null;
    return;
  }
  for (const words of commands) {
    let at = 0;
    while (/^\w+=/.test(words[at] ?? "")) at++;
    const program = words[at];
    if (program === undefined) continue;
    if (SHELL.test(program)) {
      at++;
      while (words[at]?.startsWith("-") && !SHELL_SCRIPT_FLAG.test(words[at]!)) at++;
      const inner = SHELL_SCRIPT_FLAG.test(words[at] ?? "") ? words[at + 1] : undefined;
      if (inner !== undefined) readScript(inner, cwd, checkout, depth + 1);
      else if (words.some(mentionsSwitch)) checkout.branch = null;
      continue;
    }
    if (program === "cd" || program === "pushd" || program === "popd") {
      const here = words.length === at + 2 && (words[at + 1] === cwd || words[at + 1] === ".");
      checkout.elsewhere = !here;
      continue;
    }
    if (program !== "git") {
      if (words.some(mentionsSwitch)) checkout.branch = null;
      continue;
    }
    at++;
    let inFolder = !checkout.elsewhere;
    while (words[at]?.startsWith("-")) {
      const flag = words[at]!;
      if (flag === "-C") inFolder &&= words[at + 1] === cwd || words[at + 1] === ".";
      if (flag.startsWith("--git-dir") || flag.startsWith("--work-tree")) inFolder = false;
      at += flag === "-C" || flag === "-c" ? 2 : 1;
    }
    if (words[at] !== "checkout" && words[at] !== "switch") {
      if (words.slice(at).some(mentionsSwitch)) checkout.branch = null;
      continue;
    }
    const args = words.slice(at + 1);
    const paths = args.indexOf("--");
    if (
      (paths !== -1 && paths < args.length - 1) ||
      args.includes("-p") ||
      args.includes("--patch")
    ) {
      continue;
    }
    if (!inFolder || args.includes("-d") || args.includes("--detach")) {
      checkout.branch = null;
      continue;
    }
    const created = args.findIndex((arg) => BRANCH_CREATING_FLAGS.has(arg));
    const refs = args.filter((arg) => arg === "-" || !arg.startsWith("-"));
    if (created !== -1) checkout.branch = args[created + 1] ?? null;
    else if (refs.length === 1) checkout.branch = refs[0]!;
  }
}

/**
 * The branch a run's shell commands, oldest first, last asked git to put `cwd` on with
 * `git checkout` or `git switch`. Null when they asked for none, or when a command that mentions
 * either word cannot be read for certain, so that text which only quotes a checkout (a
 * here-document, an `echo`) never counts as one.
 */
export function lastRequestedBranch(commands: ReadonlyArray<string>, cwd: string): string | null {
  const checkout: Checkout = { branch: null, elsewhere: false };
  for (const command of commands) {
    checkout.elsewhere = false;
    readScript(command, cwd, checkout, 0);
  }
  return checkout.branch;
}
