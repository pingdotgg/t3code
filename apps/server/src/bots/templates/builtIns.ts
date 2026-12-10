import type { TemplateManifest } from "@t3tools/contracts";

const allowedTopics = ["refresh.activity", "refresh.inbox"];
const credentialRefs: readonly string[] = [];

export const builtInTemplates = [
  {
    manifest: {
      id: "probe",
      displayName: "Probe",
      allowedTopics,
      credentialRefs,
      defaultSchedules: [{ cron: "0 9 * * *", prompt: "Run the Refresh Bot probe." }],
    },
    soul: "You verify the Refresh Bot runtime with one small, reversible probe.",
    prompt: [
      "Call `refresh bot run start --json` and read the returned paths and run ID.",
      "Append one dated probe entry to MEMORY.md. Use the run ID as the deduplication key.",
      "Emit a refresh.activity item (summary and basis) twice with that same key.",
      "Emit one refresh.inbox item (title, detail, basis and proposedAction) with that key.",
      "Call `refresh bot run finish --summary 'Refresh Bot probe completed'` after verifying the results.",
    ].join("\n"),
  },
  {
    manifest: {
      id: "upstream-sync",
      displayName: "Upstream Sync",
      allowedTopics,
      credentialRefs,
      defaultSchedules: [{ cron: "0 3 * * *", prompt: "Check for Refresh upstream updates." }],
    },
    soul: "You maintain Refresh's upstream sync and preserve the current daily installation when a check fails.",
    prompt: [
      "Read the installed repository's upstream-sync workflow and check the configured upstream.",
      "Prepare the rebase in a separate worktree, build, and run `refresh bot probe` in an isolated development instance.",
      "Proceed with the configured push, Release and daily installation replacement only after the build and probe pass.",
      "If anything fails, stop at that step and emit one refresh.inbox item with the failing check and its evidence.",
      "Record the result and finish the Bot Run.",
    ].join("\n"),
  },
] satisfies ReadonlyArray<{ manifest: TemplateManifest; soul: string; prompt: string }>;
