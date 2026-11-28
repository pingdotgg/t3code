import { DEFAULT_RUN_RECIPIENT } from "@t3tools/client-runtime/runs/presentation";
import type { PluginRunMessage } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applyReply,
  runComposerView,
  runMessageRowView,
  runOutboxMessages,
  type RunComposerView,
} from "./runComposer.logic";

const resumesAt = "2026-11-28T20:31:00.000Z";
const defaultInput: Parameters<typeof runComposerView>[0] = {
  text: "Hold the deploy",
  to: DEFAULT_RUN_RECIPIENT,
  block: null,
  rateLimitedUntil: null,
};

function view(canSend: boolean, hint: RunComposerView["hint"], tone: RunComposerView["tone"]) {
  return { canSend, hint, tone };
}

describe("run composer send rules", () => {
  it.each<{
    name: string;
    input: Partial<typeof defaultInput>;
    expected: RunComposerView;
  }>([
    {
      name: "default recipient addresses the supervisor and reads at check-in",
      input: {},
      expected: view(true, { kind: "reads-at-check-in" }, "muted"),
    },
    {
      name: "refuses /model without another hint competing",
      input: { text: "/model" },
      expected: view(false, { kind: "refused", refusal: "slash-command" }, "warning"),
    },
    {
      name: "refuses !ls without another hint competing",
      input: { text: "!ls" },
      expected: view(false, { kind: "refused", refusal: "bang-command" }, "warning"),
    },
    {
      name: "refuses a slash command before line flattening and the Driver warning",
      input: { text: "/model\nKeep it", to: "driver", rateLimitedUntil: resumesAt },
      expected: view(false, { kind: "refused", refusal: "slash-command" }, "warning"),
    },
    {
      name: "refuses a bang command before the file and rate-limit hints",
      input: { text: `!ls ${"é".repeat(2_000)}`, rateLimitedUntil: resumesAt },
      expected: view(false, { kind: "refused", refusal: "bang-command" }, "warning"),
    },
    {
      name: "refuses a slash even after leading whitespace and without a command name",
      input: { text: " \n/" },
      expected: view(false, { kind: "refused", refusal: "slash-command" }, "warning"),
    },
    {
      name: "refuses a bang even after leading whitespace and without a command name",
      input: { text: "\t!" },
      expected: view(false, { kind: "refused", refusal: "bang-command" }, "warning"),
    },
    {
      name: "ignores slash and bang characters in the body",
      input: { text: "Use /config!" },
      expected: view(true, { kind: "reads-at-check-in" }, "muted"),
    },
    {
      name: "keeps LF text sendable and shows flattening before Driver and rate-limit hints",
      input: { text: "a\nb", to: "driver", rateLimitedUntil: resumesAt },
      expected: view(true, { kind: "flattened" }, "warning"),
    },
    {
      name: "recognizes CRLF and repeated breaks as flattened text",
      input: { text: "a\r\n\r\nb" },
      expected: view(true, { kind: "flattened" }, "warning"),
    },
    {
      name: "recognizes a lone CR as a line break",
      input: { text: "a\rb" },
      expected: view(true, { kind: "flattened" }, "warning"),
    },
    {
      name: "keeps 4000 UTF-8 bytes inline",
      input: { text: "é".repeat(2_000) },
      expected: view(true, { kind: "reads-at-check-in" }, "muted"),
    },
    {
      name: "sends 4001 UTF-8 bytes as a file ahead of Driver and rate-limit hints",
      input: { text: `${"é".repeat(2_000)}a`, to: "driver", rateLimitedUntil: resumesAt },
      expected: view(true, { kind: "as-file" }, "muted"),
    },
    {
      name: "uses file delivery when the flattened line would exceed 4000 bytes",
      input: { text: `${"a".repeat(3_998)}\nb` },
      expected: view(true, { kind: "as-file" }, "muted"),
    },
    {
      name: "allows 65536 characters by file",
      input: { text: "a".repeat(65_536) },
      expected: view(true, { kind: "as-file" }, "muted"),
    },
    {
      name: "refuses 65537 characters instead of promising file delivery",
      input: { text: "a".repeat(65_537) },
      expected: view(false, { kind: "refused", refusal: "too-long" }, "warning"),
    },
    {
      name: "warns that Driver bypasses the supervisor even during a rate limit",
      input: { to: "driver", rateLimitedUntil: resumesAt },
      expected: view(true, { kind: "bypasses-supervisor" }, "warning"),
    },
    {
      name: "queues a Supervisor message until the supplied rate-limit time",
      input: { rateLimitedUntil: resumesAt },
      expected: view(true, { kind: "queues-until", at: resumesAt }, "muted"),
    },
    {
      name: "disables an empty Supervisor draft without showing a refusal",
      input: { text: "" },
      expected: view(false, { kind: "reads-at-check-in" }, "muted"),
    },
    {
      name: "disables a break-only draft without showing an empty refusal",
      input: { text: " \r\n\t " },
      expected: view(false, { kind: "flattened" }, "warning"),
    },
    {
      name: "disables an empty Driver draft and still explains bypassing",
      input: { text: "", to: "driver" },
      expected: view(false, { kind: "bypasses-supervisor" }, "warning"),
    },
    {
      name: "shows the offline block before a command refusal and other hints",
      input: { block: "offline", text: "/model\na", to: "driver", rateLimitedUntil: resumesAt },
      expected: view(false, { kind: "blocked", block: "offline" }, "muted"),
    },
    {
      name: "shows the unavailable block even for a sendable multiline draft",
      input: { block: "steering-unavailable", text: "a\nb" },
      expected: view(false, { kind: "blocked", block: "steering-unavailable" }, "muted"),
    },
    {
      name: "shows the permission block even for a sendable Driver draft",
      input: { block: "no-permission", to: "driver" },
      expected: view(false, { kind: "blocked", block: "no-permission" }, "muted"),
    },
    {
      name: "shows the closed block even with a rate-limit time",
      input: { block: "run-closed", rateLimitedUntil: resumesAt },
      expected: view(false, { kind: "blocked", block: "run-closed" }, "muted"),
    },
  ])("$name", ({ input, expected }) => {
    expect(runComposerView({ ...defaultInput, ...input })).toEqual(expected);
  });
});

const message: PluginRunMessage = {
  id: "message-1",
  slug: "deploy",
  to: "supervisor",
  text: "Hold the deploy",
  sentText: null,
  filePath: null,
  attachmentCount: 0,
  status: "queued",
  reason: null,
  detail: null,
  targetSessionId: null,
  attempts: 0,
  createdAt: "2026-11-28T20:25:00.000Z",
  updatedAt: "2026-11-28T20:30:00.000Z",
  deliveredAt: null,
};

describe("run outbox", () => {
  it.each<{
    name: string;
    changes: Partial<PluginRunMessage>;
    expected: ReturnType<typeof runMessageRowView>;
  }>([
    {
      name: "queued Supervisor message offers only Cancel and identifies the idle recipient",
      changes: {},
      expected: {
        status: "queued",
        reason: null,
        canCancel: true,
        canRetry: false,
        wayOut: "cancel",
        idleRecipient: "supervisor",
        stuckSince: null,
      },
    },
    {
      name: "queued Driver message identifies Driver instead of the default recipient",
      changes: { to: "driver" },
      expected: {
        status: "queued",
        reason: null,
        canCancel: true,
        canRetry: false,
        wayOut: "cancel",
        idleRecipient: "driver",
        stuckSince: null,
      },
    },
    {
      name: "sending message offers neither recovery action",
      changes: { status: "sending" },
      expected: {
        status: "sending",
        reason: null,
        canCancel: false,
        canRetry: false,
        wayOut: null,
        idleRecipient: null,
        stuckSince: null,
      },
    },
    {
      name: "unconfirmed message offers only retry",
      changes: { status: "unconfirmed", reason: "not-confirmed" },
      expected: {
        status: "unconfirmed",
        reason: "not-confirmed",
        canCancel: false,
        canRetry: true,
        wayOut: "retry",
        idleRecipient: null,
        stuckSince: null,
      },
    },
    {
      name: "failed message keeps its reason and offers only retry",
      changes: { status: "failed", reason: "target-missing" },
      expected: {
        status: "failed",
        reason: "target-missing",
        canCancel: false,
        canRetry: true,
        wayOut: "retry",
        idleRecipient: null,
        stuckSince: null,
      },
    },
    {
      name: "failed message without a reason still offers retry",
      changes: { status: "failed" },
      expected: {
        status: "failed",
        reason: null,
        canCancel: false,
        canRetry: true,
        wayOut: "retry",
        idleRecipient: null,
        stuckSince: null,
      },
    },
    {
      name: "stuck message offers both actions and restart guidance, using creation time",
      changes: { status: "stuck", reason: "unsettled-send" },
      expected: {
        status: "stuck",
        reason: "unsettled-send",
        canCancel: true,
        canRetry: true,
        wayOut: "restart-session",
        idleRecipient: null,
        stuckSince: "2026-11-28T20:25:00.000Z",
      },
    },
  ])("$name", ({ changes, expected }) => {
    expect(runMessageRowView({ ...message, ...changes })).toEqual(expected);
  });

  it("drops delivered and cancelled messages and preserves the order of pending messages", () => {
    const messages: PluginRunMessage[] = [
      { ...message, id: "first", status: "stuck" },
      { ...message, id: "delivered", status: "delivered" },
      { ...message, id: "second", status: "failed" },
      { ...message, id: "third", status: "queued" },
      { ...message, id: "cancelled", status: "cancelled" },
      { ...message, id: "fourth", status: "unconfirmed" },
      { ...message, id: "fifth", status: "sending" },
    ];
    expect(runOutboxMessages(messages).map(({ id }) => id)).toEqual([
      "first",
      "second",
      "third",
      "fourth",
      "fifth",
    ]);
  });

  it("renders no outbox rows when there are no messages", () => {
    expect(runOutboxMessages([])).toEqual([]);
  });
});

describe("reply to a run question", () => {
  it.each([
    {
      name: "puts the quote before an existing draft without trimming its whitespace",
      question: "Proceed?",
      draft: "  Yes.\nTomorrow.  ",
      expected: "> Proceed?\n\n  Yes.\nTomorrow.  ",
    },
    {
      name: "leaves space to answer when nothing has been typed",
      question: "Proceed?",
      draft: "",
      expected: "> Proceed?\n\n",
    },
    {
      name: "quotes all lines of a question, including a blank line and mixed newlines",
      question: "Which repo?\r\n\r\nFirst or second?\rLast call.",
      draft: "The first.",
      expected: "> Which repo?\n> \n> First or second?\n> Last call.\n\nThe first.",
    },
    {
      name: "preserves an existing reply when replying to another question",
      question: "Which branch?",
      draft: "> Which repo?\n\nRuCode",
      expected: "> Which branch?\n\n> Which repo?\n\nRuCode",
    },
  ])("$name", ({ draft, question, expected }) => {
    expect(applyReply(draft, question)).toBe(expected);
  });
});
