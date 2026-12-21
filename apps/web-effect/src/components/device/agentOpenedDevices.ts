import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  type DeviceServiceState,
  EnvironmentId,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { Command } from "effect/ui";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Atom, AtomRegistry } from "effect/reactivity";

import * as DeviceApi from "../../services/DeviceApi.ts";
import * as Environments from "../../services/Environments.ts";
import * as EnvironmentServices from "../../services/EnvironmentServices.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import { readStoredText, storedJson, storedKeys } from "../../lib/storage.ts";
import {
  APPS_WEB_RIGHT_PANEL_KEY,
  appsWebPersistedState,
  panelTabsFromAppsWeb,
} from "../panel/appsWebPanels.ts";
import { rightPanelStorageKey } from "../panel/panelFront.ts";
import { PanelSurface } from "../panel/panelSurface.ts";
import { DeviceTabTarget, deviceTabId } from "./deviceTarget.ts";

// apps/web keeps the device tabs a user closed in its right-panel store, per thread, so a device
// the agent opens again does not bring them back.
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const recordOf = (value: unknown): Readonly<Record<string, unknown>> =>
  isRecord(value) ? value : {};

/** apps/web's dismissedDeviceSurfaceIds of `threadKey`'s panel. */
export const dismissedDevicesIn = (
  store: Readonly<Record<string, unknown>>,
  threadKey: string,
): ReadonlyArray<string> => {
  const ids = recordOf(
    recordOf(recordOf(store.state).byThreadKey)[threadKey],
  ).dismissedDeviceSurfaceIds;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
};

/**
 * The right-panel store with `threadKey`'s dismissed device tabs changed, every other field kept:
 * apps/web's userAction adds the device tabs a user action removed, and its openDevice drops the
 * device it opens.
 */
export function withDismissedDevices(
  store: Readonly<Record<string, unknown>>,
  threadKey: string,
  change: { readonly add?: ReadonlyArray<string>; readonly remove?: string },
): Readonly<Record<string, unknown>> {
  const before = dismissedDevicesIn(store, threadKey);
  const next = [...new Set([...before, ...(change.add ?? [])])].filter(
    (id) => id !== change.remove,
  );
  if (next.length === before.length && next.every((id, index) => id === before[index])) {
    return store;
  }
  const state = recordOf(store.state);
  const byThreadKey = recordOf(state.byThreadKey);
  return {
    ...store,
    state: {
      ...state,
      byThreadKey: {
        ...byThreadKey,
        [threadKey]: { ...recordOf(byThreadKey[threadKey]), dismissedDeviceSurfaceIds: next },
      },
    },
  };
}

const SavedTabs = Schema.Struct({
  surfaces: Schema.Array(Schema.Struct({ id: Schema.String })),
  activeId: Schema.optional(Schema.String),
});

/** The tab a thread's panel saved as in front, as DiffView keeps it. */
export const savedPanelActiveId = (threadId: string): string | null =>
  Option.match(storedJson(rightPanelStorageKey(threadId), SavedTabs).read(), {
    onNone: () => null,
    onSome: (saved) => saved.activeId ?? null,
  });

/** The tab ids a thread's panel saved, as DiffView keeps them. */
export const savedPanelTabIds = (threadId: string): ReadonlyArray<string> =>
  Option.match(storedJson(rightPanelStorageKey(threadId), SavedTabs).read(), {
    onNone: () => [],
    onSome: (saved) => saved.surfaces.map((surface) => surface.id),
  });

const AgentOpenedDevice = Schema.Struct({
  thread: ScopedThreadRef,
  target: DeviceTabTarget,
});
type AgentOpenedDevice = typeof AgentOpenedDevice.Type;

// `openedAt` tells a session apart from one that ended and reopened on the same device while
// this client was disconnected.
const sessionKey = (session: DeviceServiceState["sessions"][number]) =>
  `${session.threadId}:${session.hostId}:${session.deviceId}:${session.openedAt}`;

const userDeviceOpenKey = (threadId: string, hostId: string, deviceId: string) =>
  `${threadId}\u0000${hostId}\u0000${deviceId}`;

/** Device opens the Device picker started; the picker reveals these itself, if still open. */
const userDeviceOpens = new Map<string, number>();

/** Marks a device the picker is opening for the life of `open`, so it isn't taken as the agent's. */
export const trackingUserDeviceOpen = <A, E, R>(
  target: { readonly threadId: string; readonly hostId: string; readonly deviceId: string },
  open: Effect.Effect<A, E, R>,
) => {
  const key = userDeviceOpenKey(target.threadId, target.hostId, target.deviceId);
  return Effect.acquireUseRelease(
    Effect.sync(() => userDeviceOpens.set(key, (userDeviceOpens.get(key) ?? 0) + 1)),
    () => open,
    () =>
      Effect.sync(() => {
        const count = (userDeviceOpens.get(key) ?? 1) - 1;
        if (count > 0) userDeviceOpens.set(key, count);
        else userDeviceOpens.delete(key);
      }),
  );
};

/**
 * apps/web's applyDeviceSnapshot: the device sessions started since the environment's last
 * snapshot. The first snapshot is a baseline, so a reload never reopens tabs the user closed,
 * and baselines outlive a disconnect, so a device an agent opened meanwhile still shows. A
 * session without its device listed yet stays out of the baseline, so a later snapshot opens it.
 */
export function freshDeviceSessions(
  baselines: Map<EnvironmentId, ReadonlySet<string>>,
  environmentId: EnvironmentId,
  state: DeviceServiceState,
): ReadonlyArray<AgentOpenedDevice> {
  const deviceFor = (session: DeviceServiceState["sessions"][number]) =>
    state.devices.find((entry) => entry.hostId === session.hostId && entry.id === session.deviceId);
  const previous = baselines.get(environmentId);
  baselines.set(
    environmentId,
    new Set(state.sessions.filter((session) => deviceFor(session) !== undefined).map(sessionKey)),
  );
  if (previous === undefined) return [];
  return state.sessions.flatMap((session) => {
    const device = deviceFor(session);
    if (previous.has(sessionKey(session)) || device === undefined) return [];
    // A booted AVD or Expo simulator gets a new id; `openedAs` keeps the one the picker asked for.
    const requested = session.openedAs ?? session.deviceId;
    if (userDeviceOpens.has(userDeviceOpenKey(session.threadId, session.hostId, requested))) {
      return [];
    }
    return [
      {
        thread: { environmentId, threadId: ThreadId.make(session.threadId) },
        target: {
          hostId: session.hostId,
          deviceId: session.deviceId,
          platform: device.platform,
          name: device.name,
        },
      },
    ];
  });
}

// apps/web's RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY: the panel is a sheet over the chat.
const sheetLayout = () =>
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia("(max-width: 980px)").matches;

/** apps/web's floating devices: the device each thread (`threadKey`) floats over its chat. */
export const floatingDevicesAtom = Atom.make<Readonly<Record<string, DeviceTabTarget>>>({}).pipe(
  Atom.keepAlive,
);

const withoutKey = (floating: Readonly<Record<string, DeviceTabTarget>>, threadKey: string) =>
  Object.fromEntries(Object.entries(floating).filter(([key]) => key !== threadKey));

/**
 * apps/web's applyDeviceSnapshot floating part: a floating device whose session ended closes,
 * and with Auto-show floating preview on, the devices an agent opened float over their chats.
 */
const floatDevices = (
  floating: Readonly<Record<string, DeviceTabTarget>>,
  environmentId: EnvironmentId,
  state: DeviceServiceState,
  opened: ReadonlyArray<AgentOpenedDevice>,
): Readonly<Record<string, DeviceTabTarget>> => {
  let next = floating;
  for (const [key, target] of Object.entries(floating)) {
    const ref = parseScopedThreadKey(key);
    if (ref === null || ref.environmentId !== environmentId) continue;
    const live = state.sessions.some(
      (session) =>
        session.threadId === ref.threadId &&
        session.hostId === target.hostId &&
        session.deviceId === target.deviceId,
    );
    if (!live) next = withoutKey(next, key);
  }
  for (const { thread, target } of opened) next = { ...next, [scopedThreadKey(thread)]: target };
  return next;
};

/**
 * apps/web's startAgentOpenedPreviews for devices: every connected environment's device sessions,
 * for the life of the page. A device an agent opens floats over its chat when Auto-show floating
 * preview is on, and otherwise comes out of this stream to become a panel tab; a sheet layout
 * gets neither.
 */
export const agentOpenedDevices: Stream.Stream<
  AgentOpenedDevice,
  never,
  | Environments.Environments
  | EnvironmentServices.EnvironmentServices
  | DeviceApi.DeviceApi
  | SettingsCoreApi.SettingsCoreApi
  | AtomRegistry.AtomRegistry
> = Stream.unwrap(
  Effect.gen(function* () {
    const environments = yield* Environments.Environments;
    const settings = yield* SettingsCoreApi.SettingsCoreApi;
    const registry = yield* AtomRegistry.AtomRegistry;
    // For the life of the page's stream, so they outlive a disconnect but not the page.
    const baselines = new Map<EnvironmentId, ReadonlySet<string>>();
    const context = yield* Effect.context<
      DeviceApi.DeviceApi | EnvironmentServices.EnvironmentServices
    >();
    const snapshots = (environmentId: EnvironmentId) =>
      EnvironmentServices.streamInEnvironment(environmentId)(
        Stream.unwrap(Effect.map(Effect.service(DeviceApi.DeviceApi), (api) => api.state)),
      ).pipe(
        Stream.map((state) => ({ environmentId, state })),
        Stream.catch(() => Stream.empty),
        Stream.provideContext(context),
      );
    return environments.entries.pipe(
      Stream.map((entries) =>
        entries
          .filter((entry) => entry.enabled !== false && entry.phase === "connected")
          .map((entry) => entry.environmentId),
      ),
      Stream.changesWith(
        (a, b) => a.length === b.length && a.every((id, index) => id === b[index]),
      ),
      Stream.switchMap((ids) => Stream.mergeAll(ids.map(snapshots), { concurrency: "unbounded" })),
      Stream.mapEffect(({ environmentId, state }) =>
        Effect.map(Stream.runHead(settings.clientSettings), (client) => {
          const opened = freshDeviceSessions(baselines, environmentId, state);
          const fresh = sheetLayout() ? [] : opened;
          const floating = Option.match(client, {
            onNone: () => true,
            onSome: (current) => current.browserAutoShowFloatingPreview,
          });
          registry.update(floatingDevicesAtom, (current) =>
            floatDevices(current, environmentId, state, floating ? fresh : []),
          );
          return floating ? [] : fresh;
        }),
      ),
      Stream.flatMap((opened) => Stream.fromIterable(opened)),
    );
  }),
);

const storedPanel = (threadId: string) =>
  storedJson(
    rightPanelStorageKey(threadId),
    Schema.Struct({
      environmentId: Schema.optional(Schema.String),
      surfaces: Schema.Array(PanelSurface),
      activeId: Schema.String,
      closed: Schema.optional(Schema.Array(PanelSurface)),
    }),
  );

/**
 * apps/web's openDevice saves the tab in its store at once, so a reload keeps it before the
 * thread's panel ever shows: the device's tab, in front, in place of a picking tab. A panel that
 * saved nothing here starts from the tabs apps/web had open for the thread, as DiffView does.
 */
const saveDeviceTab = ({ thread, target }: AgentOpenedDevice) => {
  const stored = storedPanel(thread.threadId);
  const saved =
    Option.getOrNull(stored.read()) ??
    panelTabsFromAppsWeb(
      appsWebPersistedState(readStoredText(APPS_WEB_RIGHT_PANEL_KEY)),
      scopedThreadKey(thread),
    );
  const surfaces = saved?.surfaces ?? [];
  const id = deviceTabId(target);
  if (surfaces.some((surface) => surface.id === id)) return;
  const tab: PanelSurface = { id, kind: "device", path: "", revealLine: 0, device: target };
  const replaced = surfaces.map((surface) => (surface.id === "device" ? tab : surface));
  stored.write({
    ...saved,
    environmentId: thread.environmentId,
    surfaces: replaced.some((surface) => surface.id === id) ? replaced : [...replaced, tab],
    activeId: id,
  });
};

export const PendingDeviceTab = Schema.Struct({
  target: DeviceTabTarget,
  /** The agent opened it, rather than the user (apps/web's `automatic` openDevice). */
  automatic: Schema.Boolean,
});
export type PendingDeviceTab = typeof PendingDeviceTab.Type;

/** Device tabs to open, per panel (`threadKey`), until the panel takes them in. */
export const pendingAgentDevicesAtom = Atom.family((_threadKey: string) =>
  Atom.make<ReadonlyArray<PendingDeviceTab>>([]).pipe(Atom.keepAlive),
);

/** Hands a device the agent opened to its thread's panel, mounted now or later. */
export class QueueAgentDevice extends Command.Service<QueueAgentDevice>()(
  "t3/device/QueueAgentDevice",
  { args: { opened: AgentOpenedDevice } },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      AtomRegistry.AtomRegistry,
      (registry) =>
        ({ opened }) =>
          Effect.sync(() => {
            saveDeviceTab(opened);
            registry.update(pendingAgentDevicesAtom(scopedThreadKey(opened.thread)), (pending) => [
              ...pending,
              { target: opened.target, automatic: true },
            ]);
          }),
    ),
  );
}

/**
 * The device tabs stopping a device closed in each environment, for the panels showing now; `seq`
 * counts the stops, so a panel acts on those after it mounted.
 */
export const stoppedDeviceTabsAtom = Atom.family((_environmentId: string) =>
  Atom.make<{ readonly seq: number; readonly ids: ReadonlyArray<string> }>({
    seq: 0,
    ids: [],
  }).pipe(Atom.keepAlive),
);

const SavedEnvironmentPanel = Schema.Struct({
  environmentId: Schema.optional(Schema.String),
  surfaces: Schema.Array(PanelSurface),
  activeId: Schema.String,
  closed: Schema.optional(Schema.Array(PanelSurface)),
});

/** The panel without the closing tabs; the tab in front gives way to the one before it. */
export function withoutTabs<P extends { readonly id: string }>(
  surfaces: ReadonlyArray<P>,
  activeId: string,
  closing: ReadonlyArray<string>,
): { readonly surfaces: ReadonlyArray<P>; readonly activeId: string } {
  const kept = surfaces.filter((surface) => !closing.includes(surface.id));
  if (kept.length === surfaces.length || !closing.includes(activeId)) {
    return { surfaces: kept, activeId };
  }
  const index = surfaces.findIndex((surface) => surface.id === activeId);
  const before = surfaces.slice(0, index).filter((surface) => !closing.includes(surface.id)).length;
  return { surfaces: kept, activeId: kept[Math.min(before, kept.length - 1)]?.id ?? "" };
}

/** Closes stopped devices' tabs in the panels saved for threads of `environmentId`. */
export function closeSavedDeviceTabs(environmentId: string, ids: ReadonlyArray<string>) {
  const prefix = rightPanelStorageKey("");
  for (const key of storedKeys()) {
    if (!key.startsWith(prefix)) continue;
    const stored = storedJson(key, SavedEnvironmentPanel);
    const saved = Option.getOrNull(stored.read());
    // A panel saved before it recorded its environment closes the tab too, as apps/web's thread
    // keys always name theirs; a device's tab id already names its host.
    if (
      saved === null ||
      (saved.environmentId !== undefined && saved.environmentId !== environmentId)
    )
      continue;
    const next = withoutTabs(saved.surfaces, saved.activeId, ids);
    if (next.surfaces.length !== saved.surfaces.length) stored.write({ ...saved, ...next });
  }
}

/**
 * apps/web's closeStoppedDevice: a powered-off device's tab closes in every thread of its
 * environment, saved panels included, and is not remembered as dismissed, so an agent can open it
 * again.
 */
export class CloseStoppedDevices extends Command.Service<CloseStoppedDevices>()(
  "t3/device/CloseStoppedDevices",
  { args: { environmentId: EnvironmentId, ids: Schema.Array(Schema.String) } },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      AtomRegistry.AtomRegistry,
      (registry) =>
        ({ environmentId, ids }) =>
          Effect.sync(() => {
            closeSavedDeviceTabs(environmentId, ids);
            registry.update(stoppedDeviceTabsAtom(environmentId), (current) => ({
              seq: current.seq + 1,
              ids,
            }));
          }),
    ),
  );
}

/** The panel took its agent-opened devices in. */
export class ClearAgentDevices extends Command.Service<ClearAgentDevices>()(
  "t3/device/ClearAgentDevices",
  { args: { threadKey: Schema.String } },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      AtomRegistry.AtomRegistry,
      (registry) =>
        ({ threadKey }) =>
          Effect.sync(() => registry.set(pendingAgentDevicesAtom(threadKey), [])),
    ),
  );
}

/**
 * apps/web's floating device Open in right panel: the float closes and the device opens in its
 * thread's panel as the user's own open.
 */
export class ExpandFloatingDevice extends Command.Service<ExpandFloatingDevice>()(
  "t3/device/ExpandFloatingDevice",
  { args: { threadKey: Schema.String, target: DeviceTabTarget } },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      AtomRegistry.AtomRegistry,
      (registry) =>
        ({ threadKey, target }) =>
          Effect.sync(() => {
            registry.update(floatingDevicesAtom, (floating) => withoutKey(floating, threadKey));
            registry.update(pendingAgentDevicesAtom(threadKey), (pending) => [
              ...pending,
              { target, automatic: false },
            ]);
          }),
    ),
  );
}

/** Closes a thread's floating device. */
export class CloseFloatingDevice extends Command.Service<CloseFloatingDevice>()(
  "t3/device/CloseFloatingDevice",
  { args: { threadKey: Schema.String } },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      AtomRegistry.AtomRegistry,
      (registry) =>
        ({ threadKey }) =>
          Effect.sync(() =>
            registry.update(floatingDevicesAtom, (floating) => withoutKey(floating, threadKey)),
          ),
    ),
  );
}
