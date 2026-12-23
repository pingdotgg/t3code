import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  VoiceBridgePendingApproval,
  VoiceBridgeProjectSnapshot,
  VoiceBridgeSnapshot,
  VoiceBridgeThreadSnapshot,
  VoiceBridgeToolName,
} from "@t3tools/contracts/voiceBridge";

import type { VoiceBridgePromptContext, VoiceBridgeToolDefinition } from "./VoiceFrontend.ts";

/** GPT-Live caps unsolicited appends at 500 tokens; keep spoken hand-backs tight for earbuds. */
const MAX_SPOKEN_SUMMARY_CHARS = 240;
const MAX_CONTEXT_APPEND_CHARS = 1_800;

const nullableString = (description: string) => ({
  type: ["string", "null"],
  description,
});

const tool = (
  name: VoiceBridgeToolName,
  description: string,
  properties: Record<string, unknown>,
): VoiceBridgeToolDefinition => ({
  type: "function",
  name,
  description,
  parameters: {
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  },
  strict: true,
});

export const VOICE_BRIDGE_TOOL_DEFINITIONS: ReadonlyArray<VoiceBridgeToolDefinition> = [
  tool(
    "voice_status",
    "Check the active project, running or waiting threads, and pending approvals. Pass project or thread to narrow the status.",
    {
      project: nullableString("Optional project id, title, or folder name."),
      thread: nullableString("Optional thread id, title, or branch name."),
    },
  ),
  tool(
    "voice_send_to_thread",
    "Send a follow-up message or steering instruction to an existing thread. Resolves the thread by id, title, or branch. Never creates a new thread; asks if ambiguous.",
    {
      thread: {
        type: "string",
        description: "Existing thread id, title, or branch name (e.g. 'the auth thread').",
      },
      message: {
        type: "string",
        description: "Exact instruction or follow-up to send to that thread.",
      },
    },
  ),
  tool(
    "voice_start_thread",
    "Start a brand-new thread with an initial prompt in the active or named project. Use only when the user asks to start new work, never to follow up on an existing thread.",
    {
      prompt: {
        type: "string",
        description: "The task prompt for the new thread.",
      },
      project: nullableString(
        "Optional target project id, title, or folder name. Omit to use the active project.",
      ),
      title: nullableString("Optional short title for the new thread."),
    },
  ),
  tool(
    "voice_interrupt",
    "Stop or interrupt an active thread run. Destructive: the first call returns a confirmationId and prompt to confirm aloud with the user; pass confirmationId only after the user explicitly confirms.",
    {
      thread: {
        type: "string",
        description: "Running thread id, title, or branch name to interrupt.",
      },
      confirmationId: nullableString(
        "Confirmation token returned by a prior voice_interrupt call, only after the user explicitly confirmed.",
      ),
    },
  ),
  tool(
    "voice_respond_approval",
    "Approve or deny a pending runtime approval request. Resolves 'that approval' when one is pending. High-impact: the first call returns a confirmationId to read back and confirm aloud; pass confirmationId only after explicit user confirmation.",
    {
      decision: {
        type: "string",
        enum: ["approve", "deny"],
        description: "Whether to approve or deny the pending request.",
      },
      thread: nullableString("Optional thread id, title, or branch holding the approval."),
      requestId: nullableString("Optional exact pending request id."),
      confirmationId: nullableString(
        "Confirmation token returned by a prior voice_respond_approval call, only after the user explicitly confirmed.",
      ),
    },
  ),
  tool(
    "voice_switch_project",
    "Switch the voice session's active project by project id, title, or folder name.",
    {
      project: {
        type: "string",
        description: "Target project id, title, or folder name.",
      },
    },
  ),
  tool(
    "voice_summarise",
    "Get a short 1-2 sentence spoken summary of a thread's latest progress, reply, or error, or of active work overall.",
    {
      thread: nullableString(
        "Optional thread id, title, or branch name. Omit to summarise active threads.",
      ),
    },
  ),
];

const normalize = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

const STRIP_FILLER = /\b(?:the|that|this|my|our|thread|project|approval|request|please)\b/g;

const queryTokens = (query: string): ReadonlyArray<string> => {
  const cleaned = normalize(query).replace(STRIP_FILLER, " ").trim();
  const base = cleaned.length > 0 ? cleaned : normalize(query);
  return base.split(/\s+/).filter((token) => token.length > 0);
};

export type TargetResolution<T> =
  | { readonly status: "matched"; readonly item: T }
  | { readonly status: "ambiguous"; readonly candidates: ReadonlyArray<T> }
  | { readonly status: "not_found" };

export function resolveProjectTarget(
  projects: ReadonlyArray<VoiceBridgeProjectSnapshot>,
  query: string | null | undefined,
  activeProjectId: ProjectId | null,
): TargetResolution<VoiceBridgeProjectSnapshot> {
  const trimmed = query?.trim() ?? "";
  if (trimmed.length === 0) {
    if (activeProjectId !== null) {
      const active = projects.find((project) => project.projectId === activeProjectId);
      if (active !== undefined) return { status: "matched", item: active };
    }
    if (projects.length === 1) return { status: "matched", item: projects[0]! };
    if (projects.length === 0) return { status: "not_found" };
    return { status: "ambiguous", candidates: projects.slice(0, 5) };
  }

  const exactId = projects.find((project) => project.projectId === trimmed);
  if (exactId !== undefined) return { status: "matched", item: exactId };

  const norm = normalize(trimmed);
  const exactName = projects.filter(
    (project) => normalize(project.title) === norm || normalize(project.workspaceBasename) === norm,
  );
  if (exactName.length === 1) return { status: "matched", item: exactName[0]! };
  if (exactName.length > 1) return { status: "ambiguous", candidates: exactName };

  const tokens = queryTokens(trimmed);
  if (tokens.length === 0) return { status: "not_found" };

  const matches = projects.filter((project) => {
    const haystack = `${normalize(project.title)} ${normalize(project.workspaceBasename)}`;
    return tokens.every((token) => haystack.includes(token));
  });
  if (matches.length === 1) return { status: "matched", item: matches[0]! };
  if (matches.length > 1) return { status: "ambiguous", candidates: matches.slice(0, 5) };
  return { status: "not_found" };
}

export function resolveThreadTarget(
  threads: ReadonlyArray<VoiceBridgeThreadSnapshot>,
  query: string | null | undefined,
  activeProjectId: ProjectId | null,
): TargetResolution<VoiceBridgeThreadSnapshot> {
  const trimmed = query?.trim() ?? "";
  if (trimmed.length === 0) {
    const running = threads.filter((thread) => thread.activeRunStatus !== null);
    if (running.length === 1) return { status: "matched", item: running[0]! };
    if (threads.length === 1) return { status: "matched", item: threads[0]! };
    if (threads.length === 0) return { status: "not_found" };
    return {
      status: "ambiguous",
      candidates: (running.length > 0 ? running : threads).slice(0, 5),
    };
  }

  const exactId = threads.find((thread) => thread.threadId === trimmed);
  if (exactId !== undefined) return { status: "matched", item: exactId };

  const norm = normalize(trimmed);
  const exact = threads.filter(
    (thread) =>
      normalize(thread.title) === norm ||
      (thread.branch !== null && normalize(thread.branch) === norm),
  );
  if (exact.length === 1) return { status: "matched", item: exact[0]! };
  if (exact.length > 1) {
    const inActive =
      activeProjectId === null
        ? []
        : exact.filter((thread) => thread.projectId === activeProjectId);
    if (inActive.length === 1) return { status: "matched", item: inActive[0]! };
    return { status: "ambiguous", candidates: exact.slice(0, 5) };
  }

  const tokens = queryTokens(trimmed);
  if (tokens.length === 0) return { status: "not_found" };

  const matches = threads.filter((thread) => {
    const haystack = [
      normalize(thread.title),
      thread.branch === null ? "" : normalize(thread.branch),
      normalize(thread.projectTitle),
    ].join(" ");
    return tokens.every((token) => haystack.includes(token));
  });
  if (matches.length === 1) return { status: "matched", item: matches[0]! };
  if (matches.length > 1) {
    const inActive =
      activeProjectId === null
        ? []
        : matches.filter((thread) => thread.projectId === activeProjectId);
    if (inActive.length === 1) return { status: "matched", item: inActive[0]! };
    return { status: "ambiguous", candidates: matches.slice(0, 5) };
  }
  return { status: "not_found" };
}

export interface ApprovalCandidate {
  readonly thread: VoiceBridgeThreadSnapshot;
  readonly approval: VoiceBridgePendingApproval;
}

export function resolveApprovalTarget(
  threads: ReadonlyArray<VoiceBridgeThreadSnapshot>,
  query: {
    readonly thread?: string | null | undefined;
    readonly requestId?: string | null | undefined;
  },
  activeProjectId: ProjectId | null,
): TargetResolution<ApprovalCandidate> {
  const pending: Array<ApprovalCandidate> = threads.flatMap((thread) =>
    thread.pendingApproval === null ? [] : [{ thread, approval: thread.pendingApproval }],
  );
  if (pending.length === 0) return { status: "not_found" };

  const requestId = query.requestId?.trim() ?? "";
  if (requestId.length > 0) {
    const matched = pending.find((entry) => entry.approval.requestId === requestId);
    return matched === undefined ? { status: "not_found" } : { status: "matched", item: matched };
  }

  const threadQuery = query.thread?.trim() ?? "";
  if (threadQuery.length === 0) {
    if (pending.length === 1) return { status: "matched", item: pending[0]! };
    const inActive =
      activeProjectId === null
        ? []
        : pending.filter((entry) => entry.thread.projectId === activeProjectId);
    if (inActive.length === 1) return { status: "matched", item: inActive[0]! };
    return { status: "ambiguous", candidates: pending.slice(0, 5) };
  }

  const threadMatch = resolveThreadTarget(
    pending.map((entry) => entry.thread),
    threadQuery,
    activeProjectId,
  );
  if (threadMatch.status === "not_found") return { status: "not_found" };
  if (threadMatch.status === "ambiguous") {
    const ids = new Set(threadMatch.candidates.map((candidate) => candidate.threadId));
    return {
      status: "ambiguous",
      candidates: pending.filter((entry) => ids.has(entry.thread.threadId)),
    };
  }
  const matched = pending.find((entry) => entry.thread.threadId === threadMatch.item.threadId);
  return matched === undefined ? { status: "not_found" } : { status: "matched", item: matched };
}

export function describeApprovalKind(kind: string): string {
  switch (kind) {
    case "command":
      return "a shell command";
    case "file-change":
      return "a file edit";
    case "file-read":
      return "a file read";
    case "user_input":
      return "a user question";
    case "auth_refresh":
      return "a sign-in refresh";
    case "dynamic_tool_call":
      return "a tool request";
    default:
      return "an approval";
  }
}

export function isVoiceActionableApprovalKind(kind: string): boolean {
  return kind === "command" || kind === "file-change" || kind === "file-read";
}

/** Strips markdown/code noise and keeps at most two short sentences suitable for earbuds. */
export function formatSpokenSummary(
  raw: string,
  maxChars: number = MAX_SPOKEN_SUMMARY_CHARS,
): string {
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/[*_~>]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length === 0) return "";

  const sentences = cleaned.match(/(?:[^.!?]|[.!?](?!\s|$))+[.!?]?/g) ?? [cleaned];
  const short = sentences
    .slice(0, 2)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0)
    .join(" ");
  if (short.length <= maxChars) return short;
  const cut = short.slice(0, Math.max(1, maxChars - 1));
  const lastSpace = cut.lastIndexOf(" ");
  const boundary = lastSpace > maxChars * 0.6 ? cut.slice(0, lastSpace) : cut;
  return `${boundary.trimEnd()}…`;
}

function truncateForVoiceAppend(text: string): string {
  if (text.length <= MAX_CONTEXT_APPEND_CHARS) return text;
  return `${text.slice(0, MAX_CONTEXT_APPEND_CHARS - 1)}…`;
}

export function formatSnapshotForPrompt(snapshot: VoiceBridgeSnapshot): string {
  const activeProject = snapshot.projects.find((project) => project.active);
  const lines: Array<string> = [
    `Workspace snapshot (rev ${snapshot.revision}):`,
    activeProject
      ? `Active project: ${activeProject.title} (${activeProject.workspaceBasename})`
      : "Active project: none",
  ];
  if (snapshot.projects.length > 0) {
    lines.push(
      `Projects: ${snapshot.projects
        .slice(0, 8)
        .map((project) => `${project.title}${project.active ? "*" : ""}`)
        .join(", ")}`,
    );
  }
  const pendingApprovals = snapshot.threads.filter((thread) => thread.pendingApproval !== null);
  if (pendingApprovals.length > 0) {
    lines.push(
      `Pending approvals: ${pendingApprovals
        .slice(0, 5)
        .map(
          (thread) =>
            `${thread.title} (${thread.pendingApproval!.summary}${
              thread.pendingApproval!.userOnly ? ", app-only" : ""
            })`,
        )
        .join("; ")}`,
    );
  }
  if (snapshot.threads.length === 0) {
    lines.push("Threads: none");
  } else {
    lines.push("Threads:");
    for (const thread of snapshot.threads.slice(0, 12)) {
      const state = thread.activeRunStatus ?? thread.status;
      const branch = thread.branch ? ` [${thread.branch}]` : "";
      const approval = thread.pendingApproval ? ` (needs ${thread.pendingApproval.summary})` : "";
      lines.push(`- ${thread.title}${branch} in ${thread.projectTitle}: ${state}${approval}`);
    }
  }
  if (snapshot.pendingConfirmations.length > 0) {
    // Never print confirmation IDs in prompt context; they live only in the tool's confirmation_required reply.
    lines.push(
      `Awaiting spoken confirmation: ${snapshot.pendingConfirmations
        .map((entry) => entry.targetSummary)
        .join("; ")}`,
    );
  }
  return truncateForVoiceAppend(lines.join("\n"));
}

const LIVE_INSTRUCTIONS = [
  "You are the hands-free voice assistant for T3 Code. The user may be walking with earbuds and not looking at the screen.",
  "Keep replies crisp and spoken-friendly: 1-2 short sentences, no markdown, no code blocks, no long file paths.",
  "Delegate every request about projects, threads, approvals, or summaries to the backend tools before answering. Never guess thread status or invent tool output.",
  "Before stopping a thread or approving/denying an approval, read back the exact target and wait for a clear spoken yes before confirming.",
  "When a backend update arrives about a completed thread or new approval, relay it briefly in 1-2 sentences.",
  "Stop talking immediately when the user interrupts.",
].join("\n");

const BACKEND_INSTRUCTIONS = [
  "You control T3 Code through 7 voice bridge tools. Pick the narrowest tool for the user's request.",
  "Use the workspace snapshot to resolve references like 'the auth thread' or 'that approval'. If a tool reports ambiguity, ask one short clarifying question instead of guessing.",
  "Use voice_send_to_thread for existing threads and voice_start_thread only when the user asks to start new work.",
  "voice_interrupt and voice_respond_approval are gated by spoken confirmation: when they return confirmation_required, ask the user to confirm the exact target aloud, and only call again with confirmationId after the user explicitly says yes.",
  "Never claim an action succeeded unless the tool returned ok: true. Report errors and app-only approvals honestly in plain speech.",
].join("\n");

export function buildBridgePromptContext(snapshot: VoiceBridgeSnapshot): VoiceBridgePromptContext {
  const snapshotText = formatSnapshotForPrompt(snapshot);
  return {
    liveInstructions: `${LIVE_INSTRUCTIONS}\n\n${snapshotText}`,
    backendInstructions: `${BACKEND_INSTRUCTIONS}\n\n${snapshotText}`,
    snapshotText,
    tools: VOICE_BRIDGE_TOOL_DEFINITIONS,
  };
}
