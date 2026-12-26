import type { SwarmTeam } from "@t3tools/contracts/composerContext";

const brief = {
  research: "Investigate and synthesize findings. Cite sources and distinguish inference.",
  write: "Draft and edit the requested text for its audience.",
  create: "Produce the requested creative work with available tools.",
  code: "Work on the requested engineering task and verify the result.",
};

// Applied only at provider dispatch. The timeline, queued editor and retries retain user text.
export function teamPrompt(text: string, team: SwarmTeam): string {
  if (team.mode === "forum") {
    return (
      "This is an All Hands discussion. Use t3_forum, not delegate_task. Do not launch a swarm.\n\n" +
      text
    );
  }
  const lines = [brief[team.kind]];
  if (team.sources.length)
    lines.push("Requested sources (report inaccessible sources): " + JSON.stringify(team.sources));
  if (team.skills.length)
    lines.push("Use these installed skills: " + team.skills.map((name) => "$" + name).join(", "));
  if (team.mode === "one") {
    lines.push(
      "The user explicitly selected Solo. Do the work yourself without any delegated or native workers.",
    );
  } else {
    lines.push(
      team.helpers.length
        ? "The user explicitly requests parallel T3 delegation. Use T3 Code delegate_task, not native subagents. Do not pass target; T3 binds each pin or routes Auto. Report unavailable assignments without substituting."
        : "The user explicitly requests parallel T3 delegation (Swarm Auto). Use T3 Code delegate_task, not native subagents. Pass target when following the user's or active skill's model/role pipeline; omit target only to let T3 route Auto. Report unavailable assignments without substituting.",
    );
    if (team.mode === "compare") {
      lines.push(
        "Request independent read-only answers to the identical task from each listed helper. Do not share their answers with each other. Present each answer separately with attribution.",
      );
      lines.push(
        team.synthesis
          ? "Then synthesize the differences and your recommendation."
          : "Do not synthesize or rank the answers.",
      );
    } else {
      lines.push(
        "Coordinate disjoint assignments and integrate the results. Use separate worktrees for parallel writers.",
      );
    }
    if (team.helpers.length) {
      lines.push(
        "Call delegate_task once per listed assignment with its exact clientRequestId and title. Do not add unlisted helpers. Assignments:",
      );
      for (const h of team.helpers)
        lines.push(
          JSON.stringify({ clientRequestId: h.id, title: h.role, instructions: h.instructions }),
        );
    } else lines.push("Choose a suitable number of helpers and divide the work.");
    lines.push(
      "Verify completed work and identify failures, cancellations and assignments not run.",
    );
  }
  if (team.evaluation === "lead") lines.push("Review the result against the user's requirements.");
  if (team.evaluation === "independent")
    lines.push(
      "Use an independent reviewer from the requested team. If none can independently review, disclose that.",
    );
  return lines.join("\n") + "\n\nUser task:\n" + text;
}
