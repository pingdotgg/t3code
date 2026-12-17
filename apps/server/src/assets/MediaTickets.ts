import {
  type MediaCut,
  type MediaTicketCommand,
  type ThreadId,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

type Ticket = {
  threadId: ThreadId;
  token: string;
  duration: number;
  expires: number;
  phase: string;
  cut?: MediaCut;
};
const refused = () =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: "Media ticket unavailable for this thread or request.",
  });
const make = Effect.sync(() => {
  const entries = new Map<string, Ticket>();
  const lookup = Effect.fn("MediaTickets.lookup")(function* (threadId: ThreadId, ticket: string) {
    const now = yield* Clock.currentTimeMillis;
    const entry = entries.get(ticket);
    if (!entry || entry.expires <= now || entry.threadId !== threadId) return yield* refused();
    return entry;
  });
  return {
    exchange: Effect.fn("MediaTickets.exchange")(function* (
      command: typeof MediaTicketCommand.Type,
    ) {
      const { ticket, threadId, token } = command;
      const now = yield* Clock.currentTimeMillis;
      if (command.action === "grant") {
        for (const [id, existing] of entries) if (existing.expires <= now) entries.delete(id);
        if (entries.size >= 512 || entries.has(ticket)) return yield* refused();
        entries.set(ticket, {
          token,
          threadId,
          duration: command.duration,
          phase: "waiting",
          expires: now + 600000,
        });
        return {};
      }
      const entry = yield* lookup(threadId, ticket);
      if (entry.token !== token) return yield* refused();
      if (command.action === "finish") {
        if (entry.phase === "waiting" || entry.phase === "submitted" || entry.phase === "review") {
          entry.phase = command.phase;
          entry.expires = now + 600000;
        }
        return {};
      }
      if (entry.phase === "submitted" && entry.cut) {
        entry.phase = "review";
        entry.expires = now + 7200000;
        return { cut: entry.cut };
      }
      if (entry.phase === "review" && entry.cut) return { cut: entry.cut };
      if (entry.phase !== "waiting") return yield* refused();
      return {};
    }),
    status: Effect.fn("MediaTickets.status")(function* (threadId: ThreadId, ticket: string) {
      const { duration, phase } = yield* lookup(threadId, ticket);
      return { duration, phase };
    }),
    submit: Effect.fn("MediaTickets.submit")(function* (
      threadId: ThreadId,
      ticket: string,
      cut: MediaCut,
    ) {
      const entry = yield* lookup(threadId, ticket);
      const { start, end, format, mute } = cut;
      const previous = entry.cut;
      if (previous) {
        if (
          previous.start !== start ||
          previous.end !== end ||
          previous.format !== format ||
          previous.mute !== mute
        )
          return yield* refused();
      } else {
        if (
          entry.phase !== "waiting" ||
          !(start >= 0 && end > start && end <= entry.duration && end - start <= 3600)
        )
          return yield* refused();
        entry.cut = { start, end, format, mute };
        entry.phase = "submitted";
      }
      return { duration: entry.duration, phase: entry.phase };
    }),
  };
});
export class MediaTickets extends Context.Service<MediaTickets, Effect.Success<typeof make>>()(
  "t3/assets/MediaTickets",
) {}
export const layer = Layer.effect(MediaTickets, make);
