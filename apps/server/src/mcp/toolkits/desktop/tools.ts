import {
  DesktopActInput,
  DesktopActResult,
  DesktopControlError,
  DesktopObserveInput,
  DesktopObserveResult,
  DesktopRememberInput,
  DesktopRememberResult,
  DesktopStepInput,
  DesktopStepResult,
  TandemShowInput,
  TandemShowResult,
  TandemListeningInput,
  TandemListeningResult,
  TandemSpeakReplyInput,
  TandemSpeakReplyResult,
  TandemTaskAddInput,
  TandemTaskAddResult,
  TandemTaskListInput,
  TandemTaskListResult,
  TandemTaskUpdateInput,
  TandemTaskUpdateResult,
  TandemPromoteInput,
  TandemPromoteResult,
  TandemUseThreadInput,
  TandemUseThreadResult,
} from "@t3tools/contracts/desktopControl";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { TandemVoiceInput, TandemVoiceState } from "@t3tools/contracts/tandemVoice";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as Actor from "../../../desktopControl/Actor.ts";
import * as ClickFinder from "../../../desktopControl/ClickFinder.ts";
import * as DesktopControl from "../../../desktopControl/DesktopControl.ts";
import * as TandemMemory from "../../../desktopControl/TandemMemory.ts";
import * as TandemTaskLedger from "../../../desktopControl/TandemTaskLedger.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  DesktopControl.DesktopControl,
  TandemMemory.TandemMemory,
  ThreadManagementService.ThreadManagementService,
];

const failure = Schema.Union([DesktopControlError, OrchestratorMcpFailure]);

export const DesktopObserveTool = Tool.make("desktop_observe", {
  description:
    "Screenshot one display of the user's Mac (the machine The Hub's server runs on), with the front app, the pointer, every display's size and every ink mark still on screen. The screenshot shows your own cursor and ink too. Call before desktop_act and again after it to check the result. Coordinates for desktop_act are this screenshot's pixels.",
  parameters: DesktopObserveInput,
  success: DesktopObserveResult,
  failure,
  dependencies,
})
  .annotate(Tool.Title, "See the desktop")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsOnly);

const DesktopActTool = Tool.make("desktop_act", {
  description:
    "Use the user's Mac like a person at the keyboard: click, type, press keys, scroll, drag and open apps, with your own on-screen cursor while the user's pointer stays where they left it. Also draws ink on screen (points with labels, text, circles, arrows, highlights) to show the user things; ink stays until you clear it. Every line is checked before any runs; the batch stops at the first line that fails. The user can stop you at any moment; a stop ends your turn and refuses desktop tools until their next message.",
  parameters: DesktopActInput,
  success: DesktopActResult,
  failure,
  dependencies,
})
  .annotate(Tool.Title, "Use the desktop")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsOnly);

const DesktopRememberTool = Tool.make("desktop_remember", {
  description:
    "Write, replace or remove one entry of Tandem memory, the note on this Mac that later threads get with their first desktop call. Write when something works after a failure (an app's real name for open, where its window lives, a faster shortcut); fix or remove wrong entries; reuse keys, no near-duplicates. Apps, displays, shortcuts and techniques only: no people, message contents or credentials.",
  parameters: DesktopRememberInput,
  success: DesktopRememberResult,
  failure,
  dependencies,
})
  .annotate(Tool.Title, "Remember for Tandem")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsWhileTandemMemoryOn);

const TandemSpeakReplyTool = Tool.make("tandem_speak_reply", {
  description:
    "Show one short reply in the Tandem pill; chat text never appears there. Use it only when the user asked a question, something failed, you need a decision, or the result is not visible on screen, such as a sent message or a started thread. Do not call it after visible actions such as opening, clicking or scrolling: the action is the response.",
  parameters: TandemSpeakReplyInput,
  success: TandemSpeakReplyResult,
  failure,
  dependencies,
})
  .annotate(Tool.Title, "Speak or show a short Tandem reply")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsOnly);

const TandemListeningTool = Tool.make("tandem_listening", {
  description:
    "Turn the Tandem pill's microphone off, back on, or let Tandem sleep until the user calls it back. Only when the user asks. The pill always shows when it listens.",
  parameters: TandemListeningInput,
  success: TandemListeningResult,
  failure,
  dependencies,
})
  .annotate(Tool.Title, "Mute or unmute Tandem")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsOnly);

const TandemVoiceTool = Tool.make("tandem_voice", {
  description:
    "Read or change how Tandem reads replies aloud. Only when the user asks to turn voice on or off or change the voice or speed. set_enabled true reads every tandem_speak_reply aloud; false only shows replies. list_voices names Kokoro's voices; set_voice picks one (switching to Kokoro, a local voice that downloads about 230 MB once) or sets engine apple. Returns the saved voice and whether Kokoro is installed.",
  parameters: TandemVoiceInput,
  success: TandemVoiceState,
  failure,
  dependencies,
})
  .annotate(Tool.Title, "Change Tandem's voice")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsOnly);

const TandemUseThreadTool = Tool.make("tandem_use_thread", {
  description:
    "Send the user's next Tandem pill requests to a thread, until the pill closes. Only when the user asks. The thread it leaves keeps working.",
  parameters: TandemUseThreadInput,
  success: TandemUseThreadResult,
  failure,
  dependencies,
})
  .annotate(Tool.Title, "Move the Tandem pill to a thread")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsOnly);

const TandemPromoteTool = Tool.make("tandem_promote", {
  description:
    "Turn a Tandem bubble into a normal thread that the user keeps and sees in their thread list. Use it when a bubble's work became lasting: a long task, something the user will come back to, or when they ask to keep or open it. Not for a quick answer or action. Changing code, opening a worktree, linking a pull request, delegating or sharing already does this. It can't be undone; work in progress carries on.",
  parameters: TandemPromoteInput,
  success: TandemPromoteResult,
  failure,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Turn a Tandem bubble into a thread")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsWhileTandemLiveSessionOn);

const DesktopStepTool = Tool.make("desktop_step", {
  description:
    "Hand routine desktop steps to Tandem's actor, a fast vision model: for each step it finds the target on screen, clicks or types, and checks the expected result, without sending you screenshots. Use it for steps like opening an app, clicking a sidebar item or typing in a composer; describe targets in words, not pixels. It hands back with a reason when a target is missing or ambiguous, or when the screen doesn't show what you expected; then look with desktop_observe and decide. A user stop works as in desktop_act.",
  parameters: DesktopStepInput,
  success: DesktopStepResult,
  failure,
  dependencies: [...dependencies, Actor.Actor, ClickFinder.ClickFinder],
})
  .annotate(Tool.Title, "Hand steps to Tandem's actor")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsWithTandemActor);

export const DesktopObserveToolkit = Toolkit.make(DesktopObserveTool);
export const DesktopStepToolkit = Toolkit.make(DesktopStepTool);
export const DesktopActToolkit = Toolkit.make(
  DesktopActTool,
  DesktopRememberTool,
  TandemSpeakReplyTool,
  TandemListeningTool,
  TandemVoiceTool,
  TandemUseThreadTool,
  TandemPromoteTool,
);

const ledgerDependencies = [
  McpInvocationContext.McpInvocationContext,
  TandemTaskLedger.TandemTaskLedger,
  ThreadManagementService.ThreadManagementService,
];

const TandemListTasksTool = Tool.make("tandem_list_tasks", {
  description:
    "List the user's Tandem tasks, waiting ones first and oldest first; use it to check open work or to get a task's id and revision. Do not use it to list The Hub's threads; use t3_thread_list for that. Returns tasks with ids like 't-1', the total matching and whether the limit truncated them. It changes nothing.",
  parameters: TandemTaskListInput,
  success: TandemTaskListResult,
  failure,
  dependencies: ledgerDependencies,
})
  .annotate(Tool.Title, "List Tandem tasks")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsWhileTandemTaskLedgerOn);

const TandemCreateTaskTool = Tool.make("tandem_create_task", {
  description:
    "Add a task to the Tandem task ledger to track multi-step work, optionally linked to threads and pull requests that ping you when they change. Do not use it to change an existing task; use tandem_update_task. Returns the task with an id like 't-1' and revision 1, or the existing task with deduplicated true when idempotencyKey was used before. It saves to the ledger on this machine.",
  parameters: TandemTaskAddInput,
  success: TandemTaskAddResult,
  failure,
  dependencies: ledgerDependencies,
})
  .annotate(Tool.Title, "Create a Tandem task")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsWhileTandemTaskLedgerOn);

const TandemUpdateTaskTool = Tool.make("tandem_update_task", {
  description:
    "Change a Tandem task's title, status, note or links, or remove it, when its work moves on. Do not use it to add new work; use tandem_create_task. Takes an id like 't-1' and returns the task with its new revision, or removed true. It overwrites the saved task, and removal is permanent; pass expectedRevision to avoid overwriting a newer change.",
  parameters: TandemTaskUpdateInput,
  success: TandemTaskUpdateResult,
  failure,
  dependencies: ledgerDependencies,
})
  .annotate(Tool.Title, "Update a Tandem task")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsWhileTandemTaskLedgerOn);

const TandemShowAnswerTool = Tool.make("tandem_show_answer", {
  description:
    "Show an answer longer than 100 characters in a scrollable reader card on the user's Mac, up to 16,000 characters. Do not use it for short replies such as 'Done.'; reply in words, and use desktop_act to draw marks on the screen. Returns whether the card is shown and its id; pass that id, or the same idempotencyKey, to update it in place. It puts a card on screen, and empty text dismisses it.",
  parameters: TandemShowInput,
  success: TandemShowResult,
  failure,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    DesktopControl.DesktopControl,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Show a long Tandem answer")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsWhileTandemTaskLedgerOn);

export const TandemTaskToolkit = Toolkit.make(
  TandemListTasksTool,
  TandemCreateTaskTool,
  TandemUpdateTaskTool,
  TandemShowAnswerTool,
);
