import { scopedThreadKey } from "@t3tools/client-runtime/environment";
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
import { readStoredText, storedJson } from "../../lib/storage.ts";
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

const SavedTabs = Schema.Struct({ surfaces: Schema.Array(Schema.Struct({ id: Schema.String })) });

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

/**
 * apps/web's applyDeviceSnapshot: the device sessions started since the environment's last
 * snapshot. The first snapshot is a baseline, so a reload never reopens tabs the user closed,
 * and baselines outlive a disconnect, so a device an agent opened meanwhile still shows. A
 * session without its device listed yet stays out of the baseline, so a later snapshot opens it.
 */
function freshDeviceSessions(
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

const baselines = new Map<EnvironmentId, ReadonlySet<string>>();

// apps/web's RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY: the panel is a sheet over the chat.
const sheetLayout = () =>
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia("(max-width: 980px)").matches;

/**
 * apps/web's startAgentOpenedPreviews for devices: every connected environment's device sessions,
 * for the life of the page, as the devices an agent opened that become panel tabs. apps/web
 * floats them over the chat instead when Auto-show floating preview is on, and a sheet layout
 * gets neither.
 */
export const agentOpenedDevices: Stream.Stream<
  AgentOpenedDevice,
  never,
  | Environments.Environments
  | EnvironmentServices.EnvironmentServices
  | DeviceApi.DeviceApi
  | SettingsCoreApi.SettingsCoreApi
> = Stream.unwrap(
  Effect.gen(function* () {
    const environments = yield* Environments.Environments;
    const settings = yield* SettingsCoreApi.SettingsCoreApi;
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
          const fresh = freshDeviceSessions(baselines, environmentId, state);
          const floating = Option.match(client, {
            onNone: () => true,
            onSome: (current) => current.browserAutoShowFloatingPreview,
          });
          return floating || sheetLayout() ? [] : fresh;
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
    surfaces: replaced.some((surface) => surface.id === id) ? replaced : [...replaced, tab],
    activeId: id,
  });
};

/** Devices the agent opened, per panel (`threadKey`), until the panel takes them in. */
export const pendingAgentDevicesAtom = Atom.family((_threadKey: string) =>
  Atom.make<ReadonlyArray<DeviceTabTarget>>([]).pipe(Atom.keepAlive),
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
            registry.update(pendingAgentDevicesAtom(scopedThreadKey(opened.thread)), (targets) => [
              ...targets,
              opened.target,
            ]);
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
