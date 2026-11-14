import type { DesktopBridge, DesktopWslState } from "@t3tools/contracts/ipc";
import * as Option from "effect/Option";
import { revalidateOnMount } from "@t2code/client-runtime/state/runtime";
import type { DesktopBridge, DesktopWslState } from "@t2code/contracts";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { msg } from "gt-react";

import { markedTextEnglish, type MarkedText } from "@t3tools/client-runtime/errors";

type DesktopWslStateBridge = Pick<DesktopBridge, "getWslState">;
const WSL_SEARCH_STALE_TIME_MS = 30_000;

class DesktopWslStateUnavailableError extends Schema.TaggedError<DesktopWslStateUnavailableError>()(
  "DesktopWslStateUnavailableError",
  {},
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Desktop WSL state is unavailable.")];
  }
}

class DesktopWslStateLoadError extends Schema.TaggedError<DesktopWslStateLoadError>()(
  "DesktopWslStateLoadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Failed to load WSL state.")];
  }
}

type DesktopWslStateError = DesktopWslStateUnavailableError | DesktopWslStateLoadError;
type DesktopWslStateResult = AsyncResult.AsyncResult<DesktopWslState, DesktopWslStateError>;

function getDesktopWslStateBridge(): DesktopWslStateBridge | undefined {
  return typeof window === "undefined" ? undefined : window.desktopBridge;
}

function createDesktopWslStateAtom(getBridge: () => DesktopWslStateBridge | undefined) {
  let requestId = 0;

  return Atom.writable(
    (get): DesktopWslStateResult => {
      const previous = get.self<DesktopWslStateResult>();
      const bridge = getBridge();
      if (!bridge) {
        return AsyncResult.failWithPrevious(new DesktopWslStateUnavailableError(), { previous });
      }
      const id = ++requestId;
      let active = true;
      get.addFinalizer(() => {
        active = false;
      });
      void bridge.getWslState().then(
        (state) => {
          if (active && id === requestId) get.setSelf(AsyncResult.success(state));
        },
        (cause) => {
          if (active && id === requestId) {
            get.setSelf(
              AsyncResult.failWithPrevious(new DesktopWslStateLoadError({ cause }), {
                previous: get.self<DesktopWslStateResult>(),
              }),
            );
          }
        },
      );
      return Option.isSome(previous)
        ? AsyncResult.waitingFrom(previous)
        : AsyncResult.initial(true);
    },
    (ctx, state: DesktopWslState) => {
      requestId++;
      ctx.setSelf(AsyncResult.success(state));
    },
  ).pipe(Atom.keepAlive, Atom.withLabel("desktop:wsl-state:load"));
}

const desktopWslStateCache = createDesktopWslStateAtom(getDesktopWslStateBridge);

export const desktopWslStateAtom = desktopWslStateCache.pipe(
  revalidateOnMount(WSL_SEARCH_STALE_TIME_MS),
);

export const desktopWslAccessStateAtom = desktopWslStateCache.pipe(revalidateOnMount(0));

export function setDesktopWslState(state: DesktopWslState): void {
  appAtomRegistry.set(desktopWslStateCache, state);
}

export function refreshDesktopWslState(): void {
  appAtomRegistry.refresh(desktopWslStateCache);
}
