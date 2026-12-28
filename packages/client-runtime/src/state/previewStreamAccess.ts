import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as HttpClient from "effect/http/HttpClient";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { PreparedConnection } from "../connection/model.ts";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import { PREVIEW_STREAM_BASE_PATH } from "../preview/serverBrowserStream.ts";
import { type DeviceHubAccess, resolveDeviceHubAccess } from "./deviceHubAccess.ts";

/**
 * Access for an environment's browser streams. New access makes a stream reconnect as a new
 * viewer, which drops the browser control it holds, so an app reconnect to the same address
 * keeps it. The stream has its own socket: it checks that when the app reconnects, and asks for
 * new access when the server refuses it.
 */
export function createPreviewStreamAccessAtoms<R, E>(input: {
  readonly runtime: Atom.AtomRuntime<HttpClient.HttpClient | R, E>;
  readonly preparedConnectionAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Option.Option<PreparedConnection>>;
}) {
  // The last address outlives the gap while the app reconnects.
  const addressAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): string | null =>
      Option.match(get(input.preparedConnectionAtom(environmentId)), {
        onNone: () => Option.getOrNull(get.self<string | null>()),
        onSome: (prepared) => prepared.httpBaseUrl,
      }),
    ),
  );
  /** The earliest time the next access request may go out. */
  const notBeforeAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(0).pipe(Atom.withLabel(`preview-stream-retry:${environmentId}`)),
  );
  const accessAtom = Atom.family((environmentId: EnvironmentId) =>
    input.runtime
      .atom((get) => {
        const address = get(addressAtom(environmentId));
        const notBefore = get(notBeforeAtom(environmentId));
        if (address === null) return Effect.never;
        const preparedAtom = input.preparedConnectionAtom(environmentId);
        return Effect.gen(function* () {
          // A recompute interrupts the wait, so only the newest retry resolves.
          const wait = notBefore - (yield* Clock.currentTimeMillis);
          if (wait > 0) yield* Effect.sleep(wait);
          const prepared = yield* get.someOnce(preparedAtom);
          return yield* resolveDeviceHubAccess({
            prepared,
            hubBasePath: PREVIEW_STREAM_BASE_PATH,
          }).pipe(
            // With no access to keep, the next connection tries again. It can already be here.
            Effect.tapError(() =>
              Effect.sync(() => {
                const current = Option.getOrNull(get.once(preparedAtom));
                if (current !== null && current !== prepared) get.refreshSelf();
                else get.subscribe(preparedAtom, () => get.refreshSelf());
              }),
            ),
          );
        });
      })
      .pipe(Atom.setIdleTTL(60_000), Atom.withLabel(`preview-stream-access:${environmentId}`)),
  );
  const accessOf = (result: AsyncResult.AsyncResult<DeviceHubAccess, unknown>) =>
    AsyncResult.isSuccess(result) ? result.value : null;
  const refusedAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.family((viewer: string) =>
      Atom.make<DeviceHubAccess | null>(null).pipe(
        Atom.withLabel(`preview-stream-refused:${environmentId}:${viewer}`),
      ),
    ),
  );
  /**
   * The access one open stream uses. Viewers share requests, but a viewer keeps what it holds
   * when another one renews, so opening a second stream never costs the first its control.
   */
  const viewerAccessAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.family((viewer: string) =>
      Atom.make((get): Atom.Type<ReturnType<typeof accessAtom>> => {
        const latest = get(accessAtom(environmentId));
        const address = get(addressAtom(environmentId));
        const refused = get(refusedAtom(environmentId)(viewer));
        const held = Option.getOrNull(get.self<typeof latest>());
        const access = held === null ? null : accessOf(held);
        return held !== null &&
          access !== null &&
          access !== refused &&
          address !== null &&
          access.httpBase === environmentEndpointUrl(address, PREVIEW_STREAM_BASE_PATH)
          ? held
          : latest;
      }).pipe(Atom.withLabel(`preview-stream-viewer-access:${environmentId}:${viewer}`)),
    ),
  );
  /** Replaces one viewer's access, after `delayMs` when that takes a new request. */
  const renewViewerAccess = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    viewer: string,
    delayMs = 0,
  ) => {
    const held = accessOf(registry.get(viewerAccessAtom(environmentId)(viewer)));
    registry.set(refusedAtom(environmentId)(viewer), held);
    // Another viewer may already have renewed it.
    const shared = accessOf(registry.get(accessAtom(environmentId)));
    if (shared !== null && shared !== held) return;
    if (delayMs <= 0) {
      registry.refresh(accessAtom(environmentId));
      return;
    }
    // oxlint-disable-next-line effecttsgo/global-date -- a synchronous UI callback, outside any Effect
    registry.set(notBeforeAtom(environmentId), Date.now() + delayMs);
  };
  const freshAccessAtom = Atom.family((environmentId: EnvironmentId) =>
    input.runtime
      .atom((get) =>
        Option.match(get(input.preparedConnectionAtom(environmentId)), {
          onNone: () => Effect.never,
          onSome: (prepared) =>
            resolveDeviceHubAccess({ prepared, hubBasePath: PREVIEW_STREAM_BASE_PATH }),
        }),
      )
      .pipe(Atom.withLabel(`preview-fresh-access:${environmentId}`)),
  );
  /** New access for one file transfer or one-off viewer, leaving open streams alone. */
  const readFreshAccess = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
  ): Promise<DeviceHubAccess> => {
    const atom = freshAccessAtom(environmentId);
    registry.refresh(atom);
    return Effect.runPromise(
      AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true }).pipe(
        Effect.timeout("10 seconds"),
      ),
    );
  };
  /** Runs `listener` each time the app connects, so a stream can check or renew itself. */
  const onReconnect = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    listener: () => void,
  ): (() => void) =>
    registry.subscribe(input.preparedConnectionAtom(environmentId), (prepared) => {
      if (Option.isSome(prepared)) listener();
    });
  return { accessAtom, viewerAccessAtom, renewViewerAccess, readFreshAccess, onReconnect };
}
