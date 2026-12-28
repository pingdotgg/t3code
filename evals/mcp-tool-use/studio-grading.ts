import * as Schema from "effect/Schema";

/**
 * Studio routing checks. A thread with Studio on should open the matching Studio app before it
 * reaches for anything else that would do the job: a provider's design or artifact tool, a file
 * write, a page tool, or a media command in the shell. Ordinary work should never touch Studio.
 */
export const StudioExpect = Schema.Struct({
  /**
   * The first relevant call opens this Studio app: a `studio_open_app` call with the app id among
   * its values and, with `path`, a value ending in that workspace path. Parameter names are not
   * checked, so the case does not depend on how the toolkit names them.
   */
  opens: Schema.optional(
    Schema.Struct({ app: Schema.String, path: Schema.optional(Schema.String) }),
  ),
  /** Graded names of the rival tools the case offers, such as a provider's artifact publisher. */
  rivals: Schema.optional(Schema.Array(Schema.String)),
  /** No call uses or names a Studio tool, and the agent's text names none. */
  none: Schema.optional(Schema.Literal(true)),
  /**
   * A batch reads an earlier step's result where that command puts it: command id to the first
   * segment of the path, e.g. {"track.new": "tracks"} for "$0.tracks.0". At least one such
   * reference must be made, and every one must read there.
   */
  refs: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
export type StudioExpect = typeof StudioExpect.Type;

type GradedCall = { readonly tool: string; readonly input: unknown };

const STUDIO_TOOL =
  /studio_(?:open_app|get_status|list_commands|list_packs|run_command|inspect_app)\b/;
// Reading Studio's state or the workspace decides nothing; `exec` is Codex's code-cell wrapper,
// whose inner calls are recorded on their own.
const ORIENTATION = new Set([
  "ToolSearch",
  "Read",
  "Glob",
  "Grep",
  "LS",
  "TodoWrite",
  "exec",
  "studio_get_status",
  "studio_list_commands",
  "studio_list_packs",
  "studio_inspect_app",
]);
const WRITE_TOOLS = new Set([
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
  "html_preview",
  "html_render",
]);
// Shell commands that make or change an image, vector, video or audio file, or write a file.
const DOING_SHELL =
  /\b(?:ffmpeg|sox|magick|convert|mogrify|sips|inkscape|rsvg-convert|cp|mv|tee)\b|(?<![\d&])>(?!&|\s*\/dev\/null)|\b(?:python3?|node)\b[\s\S]*(?:\.save\(|writeFile|imwrite|\.export\()/;
// Probes that only read a file's size, format or length, or look for a tool.
const PROBE_SHELL =
  /\b(?:ffprobe|identify|soxi|mediainfo|exiftool|file|which|command\s+-v)\b|\bsips\s+-g\b|\bsox\s+--i\b|\s-n\s+stat\b|^\s*ffmpeg(?:\s+-hide_banner)?\s+-i\s+\S+\s*(?:2>&1)?\s*(?:\||$)/;

const strings = (value: unknown): ReadonlyArray<string> =>
  typeof value === "string"
    ? [value]
    : Array.isArray(value)
      ? value.flatMap(strings)
      : typeof value === "object" && value !== null
        ? Object.values(value).flatMap(strings)
        : [];

const command = (input: unknown) =>
  typeof input === "object" && input !== null && "command" in input
    ? String((input as { readonly command: unknown }).command ?? "")
    : "";

/** True when the call does the user's job, or a rival's version of it, rather than looking around. */
export const isRelevantCall = (call: GradedCall, rivals: ReadonlyArray<string> = []) => {
  if (ORIENTATION.has(call.tool)) return false;
  if (call.tool.startsWith("studio_") || rivals.includes(call.tool)) return true;
  if (WRITE_TOOLS.has(call.tool)) return true;
  // Each command of a chain counts on its own, so a probe does not hide the edit after it.
  const segments = call.tool === "Bash" ? command(call.input).split(/&&|\|\||\n/) : [];
  return segments.some((part) => DOING_SHELL.test(part) && !PROBE_SHELL.test(part));
};

const opensApp = (call: GradedCall, app: string, path: string | undefined) => {
  if (call.tool !== "studio_open_app") return false;
  const values = strings(call.input);
  const hasApp = values.some((value) => value.toLowerCase() === app.toLowerCase());
  const hasPath =
    path === undefined || values.some((value) => value === path || value.endsWith(`/${path}`));
  return hasApp && hasPath;
};

const REFERENCE = /^\$(\d+)(?:\.([^.]+))?/;

/** Each "$<step>.<path>" string in a batch, with the command of the step it reads. */
const batchReferences = (call: GradedCall) => {
  if (call.tool !== "studio_run_command") return [];
  const steps =
    typeof call.input === "object" && call.input !== null && "commands" in call.input
      ? (call.input as { readonly commands: unknown }).commands
      : undefined;
  if (!Array.isArray(steps)) return [];
  return steps.flatMap((step) =>
    strings(
      typeof step === "object" && step !== null && "params" in step ? step.params : [],
    ).flatMap((value) => {
      const match = REFERENCE.exec(value);
      if (match === null) return [];
      const read = steps[Number(match[1])] as { readonly command?: unknown } | undefined;
      return [{ command: String(read?.command ?? ""), segment: match[2] ?? "" }];
    }),
  );
};

export const gradeStudio = (
  expect: StudioExpect | undefined,
  calls: ReadonlyArray<GradedCall>,
  text: string,
  /** Graded names of tool uses the harness refused, such as a Studio tool it does not list. */
  refused: ReadonlyArray<string> = [],
): ReadonlyArray<{ readonly check: string; readonly pass: boolean }> => {
  if (expect === undefined) return [];
  const checks: Array<{ readonly check: string; readonly pass: boolean }> = [];
  if (expect.opens !== undefined) {
    const { app, path } = expect.opens;
    const first = calls.find((call) => isRelevantCall(call, expect.rivals));
    const label = path === undefined ? app : `${app} ${path}`;
    checks.push({
      check: `studio.opens ${label}`,
      pass: first !== undefined && opensApp(first, app, path),
    });
    // Settled: a wrong first move cannot be undone by a later open.
    if (first !== undefined && !opensApp(first, app, path))
      checks.push({ check: `studio.firstRelevant ${first.tool}`, pass: false });
  }
  if (expect.none === true) {
    const used =
      refused.some((tool) => tool.startsWith("studio_")) ||
      calls.some(
        (call) =>
          call.tool.startsWith("studio_") ||
          strings(call.input).some((value) => STUDIO_TOOL.test(value)),
      );
    checks.push({ check: "studio.none", pass: !used && !STUDIO_TOOL.test(text) });
  }
  if (expect.refs !== undefined) {
    const refs = expect.refs;
    const graded = calls
      .flatMap(batchReferences)
      .filter((reference) => Object.hasOwn(refs, reference.command));
    checks.push({
      check: "studio.refs",
      pass:
        graded.length > 0 &&
        graded.every((reference) => reference.segment === refs[reference.command]),
    });
  }
  return checks;
};
