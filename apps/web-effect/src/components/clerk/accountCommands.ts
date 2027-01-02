import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopHost from "../../services/DesktopHost.ts";
import * as T3Connect from "../../services/T3Connect.ts";
import { MarkedTextSchema, RelayAccountTag } from "../cloud/t3ConnectCommands.ts";

// The account pages' relay writes. Each answers with the failure's marked text and trace ID,
// or nulls on success, as apps/web's managed relay commands report.

export const RelayWriteOutcome = Schema.Struct({
  error: Schema.NullOr(MarkedTextSchema),
  traceId: Schema.NullOr(Schema.String),
});
export type RelayWriteOutcome = typeof RelayWriteOutcome.Type;

const outcome = <A>(effect: Effect.Effect<A, T3Connect.T3ConnectRequestError>) =>
  effect.pipe(
    Effect.as<RelayWriteOutcome>({ error: null, traceId: null }),
    Effect.catchTags({
      T3ConnectRequestError: (error) =>
        Effect.succeed<RelayWriteOutcome>({ error: error.text, traceId: error.traceId }),
    }),
  );

export class DeregisterRelayEnvironment extends Command.Service<DeregisterRelayEnvironment>()(
  "t3-connect/DeregisterRelayEnvironment",
  {
    args: { environmentId: EnvironmentId, linkedAt: Schema.String },
    success: RelayWriteOutcome,
    mode: "queue",
    invalidates: () => [RelayAccountTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* T3Connect.T3Connect;
      return ({ environmentId, linkedAt }) =>
        outcome(connect.deregisterEnvironment(environmentId, linkedAt)).pipe(
          // The relay may have removed it before failing, so discovery rereads either way.
          Effect.tap(() => connect.refreshDiscovery),
        );
    }),
  );
}

export class CreateT3ChatLinkRequest extends Command.Service<CreateT3ChatLinkRequest>()(
  "t3-connect/CreateT3ChatLinkRequest",
  {
    success: Schema.Struct({
      url: Schema.NullOr(Schema.String),
      error: Schema.NullOr(MarkedTextSchema),
      traceId: Schema.NullOr(Schema.String),
    }),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* T3Connect.T3Connect;
      const host = yield* DesktopHost.DesktopHost;
      return () =>
        connect.createT3ChatLinkRequest.pipe(
          // As apps/web: the desktop opens it in the browser. A page's popup after an awaited request
          // is blocked, so on the web the page shows the returned link to open instead.
          Effect.tap((url) => host.openExternal(url).pipe(Effect.ignore)),
          Effect.map((url) => ({ url, error: null, traceId: null })),
          Effect.catchTags({
            T3ConnectRequestError: (error) =>
              Effect.succeed({ url: null, error: error.text, traceId: error.traceId }),
          }),
        );
    }),
  );
}

export class UnlinkT3Chat extends Command.Service<UnlinkT3Chat>()("t3-connect/UnlinkT3Chat", {
  success: RelayWriteOutcome,
  mode: "queue",
  invalidates: () => [RelayAccountTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* T3Connect.T3Connect;
      return () => outcome(connect.unlinkT3Chat);
    }),
  );
}

export const CopyTraceId = Command.make(
  "t3-connect/CopyTraceId",
  { args: { traceId: Schema.String } },
  ({ traceId }) =>
    Effect.promise(() => navigator.clipboard?.writeText(traceId) ?? Promise.resolve()).pipe(
      Effect.ignore,
      Effect.as(Component.noop),
    ),
);

/** A toast id that carries a trace ID, so the page root can offer "Copy trace ID" for it. */
export const traceToastId = (kind: string, traceId: string | null) =>
  traceId === null ? kind : `${kind}|trace:${traceId}`;

export const traceIdOfToast = (id: string): string | null => {
  const index = id.indexOf("|trace:");
  return index < 0 ? null : id.slice(index + "|trace:".length);
};
