const PIPELINE_LABEL = /^j4:pipeline\/(.+)$/iu;
const RUN_PIPELINE_TEXT = /\brun[ \t]+pipeline[ \t]+([^\n]+)/iu;
const RUN_TEXT = /\brun\s+([^\n.,;:!?]+)/iu;
const WORD_CHARACTER = /[\p{L}\p{N}_]/u;

export type ModeChoice =
  | { readonly kind: "chat" }
  | { readonly kind: "pipeline"; readonly pipelineId: string }
  | { readonly kind: "unknown"; readonly name: string };

/**
 * Label, then "run <name>" text, then the project default, then the default, then chat. Names
 * match ignoring case, except that "run pipeline <name>" takes the longest name its line starts with.
 * `normalizeLabelName` makes label names comparable (Jira labels carry no spaces); text rules skip it.
 */
export function chooseMode(input: {
  readonly labels: ReadonlyArray<string>;
  readonly text: string;
  readonly pipelines: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  /** The default of the tracker project the issue belongs to, if it has one. */
  readonly projectPipelineId?: string | null | undefined;
  readonly defaultPipelineId: string | null;
  readonly normalizeLabelName?: (name: string) => string;
}): ModeChoice {
  const byName = (name: string) =>
    input.pipelines.find((pipeline) => pipeline.name.toLowerCase() === name.trim().toLowerCase());
  const normalize = input.normalizeLabelName;
  const byLabelName = (name: string) =>
    normalize === undefined
      ? byName(name)
      : input.pipelines.find(
          (pipeline) =>
            normalize(pipeline.name).trim().toLowerCase() === normalize(name).trim().toLowerCase(),
        );
  if (input.labels.some((label) => label.trim().toLowerCase() === "j4:chat")) {
    return { kind: "chat" };
  }
  for (const label of input.labels) {
    const name = PIPELINE_LABEL.exec(label.trim())?.[1];
    if (name === undefined) continue;
    const found = byLabelName(name);
    return found === undefined
      ? { kind: "unknown", name: name.trim() }
      : { kind: "pipeline", pipelineId: found.id };
  }
  // Only "run pipeline <name>" is unambiguous enough to ask about an unknown name; "run the tests" is chat.
  const rest = RUN_PIPELINE_TEXT.exec(input.text)?.[1]?.trim();
  if (rest !== undefined && rest !== "") {
    const lower = rest.toLowerCase();
    const found = input.pipelines
      .filter((pipeline) => {
        const name = pipeline.name.trim().toLowerCase();
        const next = lower.charAt(name.length);
        return name !== "" && lower.startsWith(name) && !WORD_CHARACTER.test(next);
      })
      .toSorted((a, b) => b.name.trim().length - a.name.trim().length)[0];
    if (found !== undefined) return { kind: "pipeline", pipelineId: found.id };
    const name = rest.split(/[.,;:!?]/u)[0]?.trim() ?? "";
    if (name !== "") return { kind: "unknown", name };
  }
  const requested = RUN_TEXT.exec(input.text)?.[1]?.trim();
  if (requested !== undefined && requested !== "") {
    const found = byName(requested);
    if (found !== undefined) return { kind: "pipeline", pipelineId: found.id };
  }
  const fallback = input.projectPipelineId ?? input.defaultPipelineId;
  if (fallback !== null) return { kind: "pipeline", pipelineId: fallback };
  return { kind: "chat" };
}
