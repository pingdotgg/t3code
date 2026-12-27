import { resolveLinkedThreadOpen } from "@t3tools/client-runtime/linked-thread";
import {
  type SideThreadOpenIntent,
  sideThreadOpenIntentOf,
} from "@t3tools/client-runtime/side-thread";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Component from "effect/ui/Component";
import type * as Html from "effect/ui/html/Html";
import * as Query from "effect/ui/Query";
import { msg, type M } from "gt-i18n";

import { environmentRouter } from "../../queries/environment.ts";
import * as Environments from "../../services/Environments.ts";
import { LinkedThreadsApi } from "../../services/LinkedThreadsApi.ts";
import { Menu, type PlainButton } from "../../ui/index.ts";

/** client-runtime's `SideThreadOpenIntent`: how the user asked to open a side thread. */
export const SideThreadIntent = Schema.Literals(["primary", "alternate", "panel", "main"]);

/** How a linked environment's thread opens here (client-runtime `resolveLinkedThreadOpen`). */
export const LinkedThreadOpenMode = Schema.Struct({
  mode: Schema.Literals(["direct", "linked", "unavailable"]),
  /** The label this client saved the thread's environment under, when it has one. */
  label: Schema.NullOr(Schema.String),
});
export type LinkedThreadOpenMode = typeof LinkedThreadOpenMode.Type;

/**
 * apps/web useLinkedThreadOpener's mode for a thread on `environmentId` that
 * `viaEnvironmentId` names: in place where this client is connected there, else read-only
 * through the link. A saved environment whose link is gone opens in place; with neither, the
 * thread can't open from here.
 */
export class LiveLinkedThreadOpen extends Query.StreamService<LiveLinkedThreadOpen>()(
  "thread/LiveLinkedThreadOpen",
  {
    args: { viaEnvironmentId: EnvironmentId, environmentId: EnvironmentId },
    success: LinkedThreadOpenMode,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      const route = yield* environmentRouter<LinkedThreadsApi>();
      return ({ viaEnvironmentId, environmentId }) =>
        Stream.unwrap(
          Effect.gen(function* () {
            // Asked only while this client has no connection of its own there, then kept.
            const linked = yield* Effect.cached(
              route
                .effect(
                  viaEnvironmentId,
                  Effect.flatMap(LinkedThreadsApi, (api) => api.names),
                )
                .pipe(
                  Effect.map((names) => names.has(environmentId)),
                  Effect.orElseSucceed(() => false),
                ),
            );
            return environments.entries.pipe(
              Stream.mapEffect((entries) => {
                const own = entries.find((entry) => entry.environmentId === environmentId);
                const connected = own?.phase === "connected";
                const decide = (isLinked: boolean): LinkedThreadOpenMode => ({
                  mode: resolveLinkedThreadOpen({
                    environmentId,
                    viaEnvironmentId,
                    own: own === undefined ? undefined : { connected },
                    linked: isLinked,
                  }),
                  label: own?.label ?? null,
                });
                return environmentId === viaEnvironmentId || connected
                  ? Effect.succeed(decide(false))
                  : Effect.map(linked, decide);
              }),
              Stream.changesWith((a, b) => a.mode === b.mode && a.label === b.label),
            );
          }),
        );
    }),
  );
}

/**
 * How a linked environment's thread opens from a row: apps/web treats every thread it can't open
 * in place as one to read through the link, including while what this client knows still loads.
 */
export function linkedThreadOpenOf(
  results: Component.KeyedResults<typeof LiveLinkedThreadOpen>,
  viaEnvironmentId: EnvironmentId,
  environmentId: EnvironmentId,
): { readonly mode: "direct" | "linked"; readonly label: string | null } {
  const found = Option.flatMap(results.get({ viaEnvironmentId, environmentId }), (entry) =>
    AsyncResult.value(entry.result),
  );
  return Option.match(found, {
    onNone: () => ({ mode: "linked", label: null }),
    onSome: ({ mode, label }) => ({ mode: mode === "direct" ? "direct" : "linked", label }),
  });
}

const isMac = () => typeof navigator !== "undefined" && isMacPlatform(navigator.platform);

type TriggerButton<M, R> = ReturnType<typeof PlainButton<M, R>>;

/**
 * apps/web useSideThreadTrigger: click and Enter open where the setting says, the modifier (Cmd
 * on a Mac, Ctrl elsewhere) or a middle click in the other place. A right-click asks `menu` to
 * open `SideThreadMenu`, which names both places.
 */
export const sideThreadTrigger = <M, R>(
  element: TriggerButton<M, R>,
  open: (intent: SideThreadOpenIntent) => M,
  menu?: (anchor: { readonly x: number; readonly y: number }) => M,
): TriggerButton<M, R> => {
  const triggered = element
    .on("click", ({ meta, ctrl, button }) =>
      open(sideThreadOpenIntentOf({ metaKey: meta, ctrlKey: ctrl, button }, isMac())),
    )
    // Middle button: opens on press, which also keeps the browser's autoscroll from starting.
    .on("mousedown", ({ button }) => (button === 1 ? open("alternate") : undefined), {
      preventDefault: true,
    })
    .on(
      "keydown",
      ({ key, meta, ctrl }) =>
        key === "Enter" &&
        sideThreadOpenIntentOf({ metaKey: meta, ctrlKey: ctrl }, isMac()) === "alternate"
          ? open("alternate")
          : undefined,
      { preventDefault: true },
    );
  return menu !== undefined
    ? triggered.on("contextmenu", ({ x, y }) => menu({ x, y }), { preventDefault: true })
    : triggered;
};

/** Where `sideThreadTrigger`'s right-click opened its menu; `panel: false` where none can show. */
export const SideThreadMenuAnchor = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  panel: Schema.Boolean,
});

/** apps/web useSideThreadTrigger's context menu, at the pointer: the side panel, then main view. */
export function SideThreadMenu<Msg>(
  h: Html.H<Msg>,
  m: M,
  input: {
    readonly key: string;
    readonly anchor: typeof SideThreadMenuAnchor.Type;
    readonly onPick: (place: "panel" | "main") => Msg;
    readonly onClose: () => Msg;
  },
) {
  const items = [
    ...(input.anchor.panel ? [{ value: "panel", label: m(msg("Open in side panel")) }] : []),
    { value: "main", label: m(msg("Open in main view")) },
  ];
  return Menu.Root(h, {
    key: input.key,
    props: {
      open: true,
      items,
      anchor: { x: input.anchor.x, y: input.anchor.y, width: 0, height: 0 },
      side: "bottom",
      align: "start",
    },
    onEmit: Menu.events(h, {
      onClose: input.onClose,
      onPick: (value) => (value === "panel" || value === "main" ? input.onPick(value) : undefined),
    }),
    view: (menu) =>
      Menu.Popup(h, menu, { width: "context" }).children(
        items.map((item) =>
          Menu.Item(h, menu, { value: item.value }).key(item.value).children(item.label),
        ),
      ),
  });
}
