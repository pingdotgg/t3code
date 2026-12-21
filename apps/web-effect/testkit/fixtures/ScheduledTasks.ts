import { ScheduledTask } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const decodeTask = Schema.decodeUnknownSync(Schema.toCodecJson(ScheduledTask));

/** An hourly task of `proj-1` that has never run; `overrides` replace fields. */
export const scheduledTask = (
  overrides: Partial<typeof ScheduledTask.Encoded> & { readonly id: string },
) =>
  decodeTask({
    title: "Nightly triage",
    prompt: "Triage the new issues",
    enabled: true,
    schedule: { type: "interval", everyMs: 3_600_000 },
    projectId: "proj-1",
    threadId: null,
    sendMode: "queue",
    workspaceStrategy: { type: "local" },
    modelSelection: { instanceId: "codex", model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    nextRunAt: "2026-01-01T01:00:00.000Z",
    lastRunAt: null,
    lastRunStatus: "never",
    lastRunError: null,
    runCount: 0,
    ...overrides,
  });
