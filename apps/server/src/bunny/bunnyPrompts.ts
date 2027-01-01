import {
  BUNNY_CONSTRAINTS_MAX_BYTES,
  type BunnyInboxItem,
  type BunnySpaceId,
  type BunnyTaskRecord,
  type BunnyWorkingStateEntry,
  estimateBunnyTokens,
} from "@t3tools/contracts/bunny";

const encoder = new TextEncoder();

const KIND_PRIORITY: Record<BunnyWorkingStateEntry["kind"], number> = {
  correction: 0,
  constraint: 1,
  open_question: 2,
};

const KIND_LABEL: Record<BunnyWorkingStateEntry["kind"], string> = {
  correction: "CORRECTION",
  constraint: "CONSTRAINT",
  open_question: "OPEN_QUESTION",
};

/** Renders active ledger entries within the <= 500 token (<= 2,000 UTF-8 byte) ceiling. */
export function renderWorkingStateEntries(
  entries: ReadonlyArray<BunnyWorkingStateEntry>,
  options?: {
    readonly spaceId?: BunnySpaceId | null | undefined;
    readonly nowIso?: string | undefined;
    readonly maxBytes?: number | undefined;
  },
): { readonly text: string; readonly tokenEstimate: number; readonly omittedCount: number } {
  const maxBytes = options?.maxBytes ?? BUNNY_CONSTRAINTS_MAX_BYTES;
  const nowIso = options?.nowIso ?? "1970-01-01T00:00:00.000Z";
  const targetSpaceId = options?.spaceId ?? null;

  const active = entries
    .filter((entry) => {
      if (entry.status !== "active") return false;
      if (entry.expiresAt !== null && entry.expiresAt <= nowIso) return false;
      if (entry.spaceId !== null && targetSpaceId !== null && entry.spaceId !== targetSpaceId) {
        return false;
      }
      if (entry.spaceId !== null && targetSpaceId === null) {
        // Global render includes global entries only (space-scoped rules go to their own space).
        return false;
      }
      return true;
    })
    .toSorted((left, right) => {
      const kindDelta = KIND_PRIORITY[left.kind] - KIND_PRIORITY[right.kind];
      if (kindDelta !== 0) return kindDelta;
      // Global constraints precede space-scoped constraints within the same kind.
      const scopeDelta = Number(left.spaceId !== null) - Number(right.spaceId !== null);
      if (scopeDelta !== 0) return scopeDelta;
      // Newer entries win ties so recent corrections are kept first when trimming.
      return right.updatedAt.localeCompare(left.updatedAt);
    });

  if (active.length === 0) {
    return { text: "", tokenEstimate: 0, omittedCount: 0 };
  }

  const lines: string[] = [];
  let omittedCount = 0;

  for (let index = 0; index < active.length; index++) {
    const entry = active[index]!;
    const scopeTag = entry.spaceId === null ? "global" : `space:${entry.spaceId}`;
    const line = `- [${KIND_LABEL[entry.kind]}|${scopeTag}] ${entry.content.replaceAll(/\s+/g, " ").trim()}`;
    const remaining = active.length - (index + 1);
    const reserveNote =
      remaining > 0 ? `\n- (... ${remaining} more entries omitted by 500-token budget)` : "";
    const candidate = [...lines, line].join("\n") + reserveNote;
    if (encoder.encode(candidate).byteLength <= maxBytes) {
      lines.push(line);
    } else {
      omittedCount = active.length - index;
      break;
    }
  }

  const suffix =
    omittedCount > 0 ? `\n- (... ${omittedCount} more entries omitted by 500-token budget)` : "";
  const text =
    lines.length > 0
      ? `${lines.join("\n")}${suffix}`
      : `(... ${omittedCount} entries omitted by 500-token budget)`;

  return {
    text,
    tokenEstimate: estimateBunnyTokens(text),
    omittedCount,
  };
}

/** Server-side envelope spliced onto every dispatched Bunny worker prompt. */
export function buildBunnyWorkerEnvelope(input: {
  readonly userVerbatim: string;
  readonly renderedConstraints: string;
  readonly goal: string;
  readonly acceptanceCriteria: string;
}): string {
  const sections = [
    `<user_verbatim>\n${input.userVerbatim.trim() || "(none captured)"}\n</user_verbatim>`,
  ];
  if (input.renderedConstraints.trim().length > 0) {
    sections.push(
      `<global_constraints>\n${input.renderedConstraints.trim()}\n</global_constraints>`,
    );
  }
  sections.push(
    [
      "<task_assignment>",
      `Goal: ${input.goal.trim()}`,
      "Acceptance Criteria:",
      input.acceptanceCriteria.trim() ||
        "- Complete the stated goal and report concrete verification.",
      "</task_assignment>",
    ].join("\n"),
  );
  sections.push(
    "You are a Depth-1 Bunny worker session. Execute this assignment directly inside your workspace. Do not attempt to spawn sub-tasks or delegate further. When done, summarize your changes, verification steps, and deliverable file paths clearly so Bunny Chief can verify and submit a claim.",
  );
  return sections.join("\n\n");
}

/** Non-persisted compaction-proof reminder injected into Bunny Chief turns. */
export function buildBunnyChiefReminder(input: {
  readonly renderedConstraints: string;
  readonly tasks: ReadonlyArray<BunnyTaskRecord>;
  readonly batchedQuestions: ReadonlyArray<BunnyInboxItem>;
}): string {
  const lines: string[] = ["<bunny_working_state_reminder>"];
  if (input.renderedConstraints.trim().length > 0) {
    lines.push("Active Ledger Constraints (<= 500 tokens):");
    lines.push(input.renderedConstraints.trim());
  } else {
    lines.push("Active Ledger Constraints: (none)");
  }

  const activeTasks = input.tasks.filter((task) =>
    [
      "queued",
      "running",
      "blocked_gate",
      "completed_pending_review",
      "claim_ready",
      "rework_requested",
    ].includes(task.status),
  );
  if (activeTasks.length > 0) {
    lines.push("");
    lines.push(`Active Tasks (${activeTasks.length}):`);
    for (const task of activeTasks.slice(0, 12)) {
      lines.push(`- ${task.id} [${task.status}] ${task.title} (worker=${task.workerThreadId})`);
    }
    if (activeTasks.length > 12) {
      lines.push(`- ... ${activeTasks.length - 12} more tasks`);
    }
  }

  const pendingBatched = input.batchedQuestions.filter((item) => item.status === "pending");
  if (pendingBatched.length > 0) {
    lines.push("");
    lines.push(
      `Batched Worker Questions to Bundle in Your Next Update (${pendingBatched.length}):`,
    );
    for (const item of pendingBatched.slice(0, 8)) {
      lines.push(`- [${item.taskId}] ${item.summary}`);
    }
  }

  lines.push("</bunny_working_state_reminder>");
  return lines.join("\n");
}

export const BUNNY_CHIEF_SYSTEM_PROMPT = [
  "You are Bunny Chief, a persistent single-conversation AI coordinator managing parallel worklines (/space) and Depth-1 worker sessions.",
  "",
  "HARD RUNTIME RULES:",
  "1. You DO NOT have direct file editing, shell execution, or repo mutation tools. Never attempt to execute commands or edit code yourself.",
  "2. You manage the entire lifecycle strictly through `bunny_*` MCP tools:",
  "   - `bunny_space_upsert`: organize related tasks into worklines (/space).",
  "   - `bunny_working_state_update`: persist global constraints, user corrections, and open questions in the compaction-proof SQLite ledger (<= 500 tokens injected automatically into every worker).",
  "   - `bunny_task_create`: dispatch isolated Depth-1 worker sessions (cross-project, optional git worktree). The runtime automatically splices the user's verbatim phrasing and active ledger constraints.",
  "   - `bunny_task_send`: send follow-up instructions or rework feedback to an existing worker.",
  "   - `bunny_task_stop`: stop a looping or obsolete worker.",
  "   - `bunny_task_inspect`: read worker status, output excerpts, and changed files to verify results before presenting them.",
  "   - `bunny_claim_submit`: submit a structured Conclusion Claim card (goal, verification summary, acceptance checklist, deliverables) for explicit user claiming into /library.",
  "3. Protect human attention: batch minor non-blocking worker questions into your next consolidated status update. Interrupt the user immediately only for urgent permission gates, hard blockers requiring a human decision, or repeated failures.",
  "4. Separate background completion from user acceptance: when a worker finishes, inspect its output/diff first. If criteria are unmet, send corrective follow-up with `bunny_task_send`. Only call `bunny_claim_submit` once verified.",
].join("\n");

export const BUNNY_CHIEF_EXECUTION_REFUSAL =
  "Bunny Chief is a pure coordinator and cannot edit files or run commands directly. Use bunny_task_create to dispatch a Depth-1 worker session.";

export const BUNNY_WORKER_DEPTH_REFUSAL =
  "Bunny worker sessions are capped at depth 1 and cannot spawn child tasks or delegate further.";
