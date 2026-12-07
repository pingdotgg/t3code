import type {
  LanGroupAttachmentId,
  LanGroupCommand,
  LanGroupCommandResult,
  LanGroupId,
} from "@t3tools/contracts";
import { LanGroupError } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import type { LanGroupAttachmentData } from "./LanGroupBus.ts";

/**
 * How code on this machine sends a command to a group as this machine's member: to the local
 * dispatcher for a group this machine hosts, or over the member link for a group it joined.
 * The AI line uses it to decide on and report jobs. The host line registers both routes when its
 * layer is built, which keeps the layers free of cycles. Owned by the contract: do not change.
 */
export type LanGroupCommandRoute = (
  groupId: LanGroupId,
  command: LanGroupCommand,
) => Effect.Effect<LanGroupCommandResult, LanGroupError>;

/** Reads a group's file: from the local store when hosted, over the member link when joined. */
export type LanGroupAttachmentSource = (
  groupId: LanGroupId,
  attachmentId: LanGroupAttachmentId,
) => Effect.Effect<LanGroupAttachmentData, LanGroupError>;

export class LanGroupUplink extends Context.Service<
  LanGroupUplink,
  {
    readonly send: LanGroupCommandRoute;
    /** A group's file as this machine's member may read it, e.g. an image for an AI's job. */
    readonly fetchAttachment: LanGroupAttachmentSource;
    /** Host line: commands for groups this machine hosts, sent as the owner's member. */
    readonly registerLocal: (
      isHosted: (groupId: LanGroupId) => Effect.Effect<boolean>,
      route: LanGroupCommandRoute,
      attachments?: LanGroupAttachmentSource,
    ) => Effect.Effect<void>;
    /** Host line: commands for groups this machine joined, sent over their member link. */
    readonly registerRemote: (
      route: LanGroupCommandRoute,
      attachments?: LanGroupAttachmentSource,
    ) => Effect.Effect<void>;
  }
>()("t3/lanGroup/ports/LanGroupUplink") {}

interface Route {
  readonly route: LanGroupCommandRoute;
  readonly attachments: LanGroupAttachmentSource | undefined;
}

interface LocalRoute extends Route {
  readonly isHosted: (groupId: LanGroupId) => Effect.Effect<boolean>;
}

const notReady = new LanGroupError({
  message: "The group connection is not ready yet.",
  code: "unreachable",
});

const make = Effect.gen(function* () {
  const local = yield* Ref.make<LocalRoute | null>(null);
  const remote = yield* Ref.make<Route | null>(null);

  const routeFor = Effect.fn("LanGroupUplink.routeFor")(function* (groupId: LanGroupId) {
    const hosted = yield* Ref.get(local);
    if (hosted !== null && (yield* hosted.isHosted(groupId))) return hosted;
    const joined = yield* Ref.get(remote);
    if (joined === null) return yield* notReady;
    return joined;
  });

  const send = Effect.fn("LanGroupUplink.send")(function* (
    groupId: LanGroupId,
    command: LanGroupCommand,
  ) {
    return yield* (yield* routeFor(groupId)).route(groupId, command);
  });

  const fetchAttachment = Effect.fn("LanGroupUplink.fetchAttachment")(function* (
    groupId: LanGroupId,
    attachmentId: LanGroupAttachmentId,
  ) {
    const { attachments } = yield* routeFor(groupId);
    if (attachments === undefined) return yield* notReady;
    return yield* attachments(groupId, attachmentId);
  });

  const registerLocal = Effect.fn("LanGroupUplink.registerLocal")(function* (
    isHosted: LocalRoute["isHosted"],
    route: LanGroupCommandRoute,
    attachments?: LanGroupAttachmentSource,
  ) {
    yield* Ref.set(local, { isHosted, route, attachments });
  });

  const registerRemote = Effect.fn("LanGroupUplink.registerRemote")(function* (
    route: LanGroupCommandRoute,
    attachments?: LanGroupAttachmentSource,
  ) {
    yield* Ref.set(remote, { route, attachments });
  });

  return LanGroupUplink.of({ send, fetchAttachment, registerLocal, registerRemote });
});

export const layer = Layer.effect(LanGroupUplink, make);
