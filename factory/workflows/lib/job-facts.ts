// Plain Node code used by the factory-status workflow. It accepts only fixed, bounded values.
// oxlint-disable effecttsgo/node-builtin-import -- a workflow file runs outside the repo, with Node alone.
import * as NodeCrypto from "node:crypto";

export const JOB_CREWS = ["claude", "grok", "opencode", "codex", "copilot", "antigravity"] as const;
export type JobCrew = (typeof JOB_CREWS)[number];

const scrubText = (value: unknown, max: number) =>
  typeof value === "string"
    ? value
        .replace(/[\u001b-\u001f\u007f]/g, " ")
        .replace(/[\s]+/g, " ")
        .trim()
        .slice(0, max)
    : "";

export const deriveJobCrew = (agentId: unknown, modelId: unknown): JobCrew | null => {
  const agent = scrubText(agentId, 80).toLowerCase();
  const model = scrubText(modelId, 120).toLowerCase();
  if (model.startsWith("opencode/") || model.endsWith("-free")) return "opencode";
  if (agent.includes("claude") || model.includes("claude")) return "claude";
  if (agent.includes("grok") || model.includes("grok")) return "grok";
  if (agent.includes("opencode") || model.includes("opencode")) return "opencode";
  if (agent.includes("codex") || model.includes("codex")) return "codex";
  if (agent.includes("copilot") || model.includes("copilot")) return "copilot";
  if (agent.includes("antigravity") || model.includes("antigravity")) return "antigravity";
  return null;
};

export interface JobProject {
  readonly key: string;
  readonly name: string;
  readonly repo: string;
}

export const deriveJobProject = (
  worktreeOrRepo: unknown,
  projects: ReadonlyArray<JobProject>,
): string | null => {
  const value = scrubText(worktreeOrRepo, 500).replaceAll("\\", "/");
  if (value === "") return null;
  const folders = value.split("/").filter((folder) => folder !== "");
  for (const folder of [...folders].toReversed()) {
    const known = projects.find(
      ({ key, repo }) =>
        key.toLowerCase() === folder.toLowerCase() ||
        repo.toLowerCase().endsWith(`/${folder.toLowerCase()}`),
    );
    if (known) return known.key;
  }
  return null;
};

export const deriveJobSeat = (displayName: unknown): string | null => {
  const name = scrubText(displayName, 160);
  const found =
    /\b(?:cto|product manager|foreman|security and risk|design lead|qa|reviewer [a-b]|integrator|senior [1-5]|junior [1-5])\b/i.exec(
      name,
    );
  if (found === null) return null;
  return found[0]
    .split(/\s+/)
    .map((word) =>
      word.length === 1 ? word.toUpperCase() : word[0]?.toUpperCase() + word.slice(1).toLowerCase(),
    )
    .join(" ")
    .slice(0, 40);
};

export const deriveJobRunKey = (runId: unknown): string | null => {
  const id = scrubText(runId, 512);
  if (id === "") return null;
  return NodeCrypto.createHash("sha256").update(id).digest("hex").slice(0, 12);
};
