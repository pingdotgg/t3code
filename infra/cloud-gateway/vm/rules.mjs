// What kind of step is this, and can we find out afterwards whether it happened? Anything not recognised is treated as reaching outside.
const READ_TOOL =
  /^(Read|Glob|Grep|LS|View|List|NotebookRead|TodoWrite|TodoRead|update_plan|WebSearch|WebFetch|ToolSearch|ExitPlanMode|EnterPlanMode|AskUserQuestion|TaskOutput|BashOutput|TaskCreate|TaskUpdate|TaskList|TaskGet|view_image|Skill)$/;
const EDIT_TOOL = /^(Edit|Write|MultiEdit|NotebookEdit|apply_patch)$/;
const READ_CMD =
  /^(ls|cat|head|tail|wc|pwd|echo|grep|rg|stat|which|file|du|df|sort|uniq|cut|tr|jq|nl|diff|true|test|sed -n|find(?!.* -(exec|delete|ok|fprint))|git (status|log|diff|show|rev-parse|ls-files|remote -v|blame|branch$|branch (-a|-v|--show-current|--list)))( |$)/;

/** Tests, builds and installs: whatever they do dies with the machine, so doing them again is fine. */
const AGAIN_CMD =
  /^((npm|pnpm|yarn|bun|vp) (ci|i|install|test|t|run (test|lint|build|typecheck|check|format)[\w:-]*)|npx (tsc|vitest|jest|ava|eslint|prettier|xo)|tsc|vitest|node --test|pytest|python3? -m pytest|cargo (test|build|check|clippy|fmt)|go (test|build|vet)|make (test|build|check)|uv sync|pip install)( |$)/;
/** `a && b` or `a | b` as parts, or null when the shell could be doing something we cannot see. */
export function parts(cmd, pipes = false) {
  const bare = cmd
    .replace(/\u0001/g, ";")
    .replace(/'[^']*'/g, "\u0001")
    .replace(/"([^"$`\\]|\\.)*"/g, "\u0001")
    .replace(/ 2>&1| 2>\/dev\/null/g, "");
  if (
    (pipes ? /[;<>`$\n"'\\()]|(^|[^&])&([^&]|$)|\|\|/ : /[;|<>`$\n"'\\()]|(^|[^&])&([^&]|$)/).test(
      bare,
    )
  )
    return null;
  const out = [];
  let at = 0,
    quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if (cmd.startsWith("&&", i)) {
      out.push(cmd.slice(at, i).trim());
      at = ++i + 1;
    } else if (pipes && c === "|") {
      out.push(cmd.slice(at, i).trim());
      at = i + 1;
    }
  }
  return [...out, cmd.slice(at).trim()];
}
/** read: no effect to lose. local: dies with the machine. outside: may have reached the world. */
export function kindOf(tool, input) {
  if (READ_TOOL.test(tool)) return "read";
  if (EDIT_TOOL.test(tool)) return "local";
  if (tool !== "Bash" || typeof input?.command !== "string") return "outside";
  const cmd = input.command.trim(),
    p = parts(cmd, true);
  if (p?.every((x) => READ_CMD.test(x) || /^cd( |$)/.test(x))) return "read";
  const q = parts(cmd, true);
  if (
    q?.every(
      (x) =>
        /^(cd|git add|git commit(?!.*--amend)|mkdir|touch|cp|mv)( |$)/.test(x) ||
        READ_CMD.test(x) ||
        AGAIN_CMD.test(x),
    )
  )
    return "local";
  return "outside";
}
export const isPush = (cmd) =>
  /(^|&&|;)\s*git push(?!.*(-f\b|--force|--delete|--mirror))/.test(cmd ?? "");
export const isCommit = (cmd) => /(^|&&|;)\s*git commit(?!.*--amend)/.test(cmd ?? "");
export const subject = (cmd) =>
  cmd
    ?.match(/ -[a-z]*m +(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([^\s"'&;|$`]+))/)
    ?.slice(1)
    .find((x) => x !== undefined)
    ?.split("\n")[0];
/** One short line saying what a step was. */
export function name(tool, input) {
  const one = (x, n = 300) =>
    String(x ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, n);
  if (tool === "Bash") return `ran \`${one(input?.command)}\``;
  if (tool === "apply_patch")
    return `edited ${[...String(input?.command ?? "").matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.*)$/gm)].map((m) => m[1]).join(", ") || "files"}`;
  if (EDIT_TOOL.test(tool))
    return `${tool === "Write" ? "wrote" : "edited"} ${one(input?.file_path ?? input?.notebook_path)}`;
  return `used ${tool} ${one(JSON.stringify(input ?? {}), 200)}`;
}
