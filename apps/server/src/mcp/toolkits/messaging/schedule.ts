import { bytesToHex, randomBytes } from "@noble/hashes/utils";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as PingState from "../../../teamRelay/ping/PingState.ts";
import * as TeamRelayChat from "../../../teamRelay/TeamRelayChat.ts";

export const ScheduleInput = Schema.Struct({
  kind: Schema.Literals(["message", "reminder"]),
  action: Schema.Literals(["create", "list", "cancel"]),
  id: Schema.optionalKey(Schema.String),
  conversationId: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z0-9_-]{1,64}$/))),
  text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4000))),
  at: Schema.optionalKey(Schema.Int),
});

export const ScheduleResult = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  items: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        text: Schema.String,
        at: Schema.Number,
        conversationId: Schema.optionalKey(Schema.String),
        state: Schema.String,
        error: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
});

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const change = Effect.fn("Messaging.schedule")(function* (
  input: typeof ScheduleInput.Type,
): Effect.fn.Return<
  typeof ScheduleResult.Type,
  OrchestratorMcpFailure | TeamRelayError,
  PingState.PingState | TeamRelayChat.TeamRelayChat
> {
  const ping = yield* PingState.PingState;
  const { action, kind, at, conversationId } = input;
  if (action === "create") {
    const now = yield* Clock.currentTimeMillis;
    const text = input.text?.trim();
    if (!text || at === undefined || at <= now)
      return yield* invalid("Give text and a future time in epoch milliseconds.");
    const id = "agent:" + bytesToHex(randomBytes(16));
    if (kind === "reminder") {
      if (conversationId) return yield* invalid("Reminders are personal. Omit conversationId.");
      yield* ping.update({
        doc: "later",
        changes: [
          {
            id,
            expectedUpdatedAt: null,
            value: { text, remindAt: at, createdAt: now, state: "in_progress" },
          },
        ],
      });
    } else {
      const chat = yield* TeamRelayChat.TeamRelayChat;
      const overview = yield* chat.overview;
      const channel = overview.channels.find((c) => c.groupId === conversationId);
      if (!channel?.member || channel.archived || channel.kind === "t3_thread")
        return yield* invalid("Choose a joined channel or DM from t3_messaging_contacts.");
      yield* ping.update({
        doc: "scheduled",
        changes: [
          {
            id,
            expectedUpdatedAt: null,
            value: {
              groupId: channel.groupId,
              content: text,
              hostKey: overview.me,
              sendAt: at,
              attachments: [],
              state: "pending",
            },
          },
        ],
      });
    }
    return { id };
  }
  if (kind === "reminder") {
    const rows = Object.values(yield* ping.read("later"));
    if (action === "list")
      return {
        items: rows.flatMap(({ id, value }) =>
          value?.state === "in_progress" &&
          value.remindAt !== undefined &&
          !value.conversationKey?.startsWith("c:")
            ? [
                {
                  id,
                  text: value.text ?? "",
                  at: value.remindAt,
                  state: value.notifiedBy ? "delivered" : "pending",
                },
              ]
            : [],
        ),
      };
    const row = rows.find((e) => e.id === input.id);
    if (
      !row?.value ||
      row.value.remindAt === undefined ||
      row.value.conversationKey?.startsWith("c:")
    )
      return yield* invalid("Choose a reminder id from list.");
    const { remindAt: _, notifiedBy: _key, ...rest } = row.value;
    yield* ping.update({
      doc: "later",
      changes: [
        {
          id: row.id,
          value: row.id.startsWith("agent:") && !row.value.conversationKey ? null : rest,
          expectedUpdatedAt: row.updatedAt,
        },
      ],
    });
    return { id: row.id };
  }
  const rows = Object.values(yield* ping.read("scheduled"));
  if (action === "list")
    return {
      items: rows.flatMap(({ id, value }) =>
        value && value.state !== "sent"
          ? [
              {
                id,
                text: value.content,
                at: value.sendAt,
                state: value.retryAt ? "retrying" : value.state,
                conversationId: value.groupId,
                ...(value.state === "failed" ? { error: value.error ?? "No room to send." } : {}),
              },
            ]
          : [],
      ),
    };
  const row = rows.find((e) => e.id === input.id);
  if (!row?.value || row.value.state === "sent")
    return yield* invalid("Choose a scheduled message id from list.");
  yield* ping.update({
    doc: "scheduled",
    changes: [{ id: row.id, value: null, expectedUpdatedAt: row.updatedAt }],
  });
  return { id: row.id };
});

export const schedule = (input: typeof ScheduleInput.Type) =>
  change(input).pipe(
    Effect.catchTags({
      TeamRelayError: (e) =>
        Effect.fail(
          new OrchestratorMcpFailure({
            code: e.reason === "disabled" ? "capability_denied" : "invalid_request",
            message: e.detail,
          }),
        ),
    }),
  );
