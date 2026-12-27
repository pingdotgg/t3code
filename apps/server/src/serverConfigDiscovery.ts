import type {
  EditorId,
  FileManagerRevealKind,
  RemoteOpenTarget,
  ServerConfig as ClientServerConfig,
  ServerConfigStreamEvent,
  ServerDirectEndpoint,
  ServerSettings as ContractServerSettings,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type * as DirectEndpoints from "./environment/DirectEndpoints.ts";
import type * as RemoteOpenTargets from "./environment/RemoteOpenTargets.ts";
import type * as ExternalLauncher from "./process/externalLauncher.ts";

const CONFIG_DISCOVERY_TIMEOUT = Duration.seconds(5);

export type EditorDiscovery = Pick<
  ExternalLauncher.ExternalLauncher["Service"],
  "resolveAvailableEditors" | "resolveFileManagerRevealKind"
>;

export type LiveServerConfigStreamEvent =
  | ServerConfigStreamEvent
  | (ServerConfigStreamEvent & {
      readonly type: "settingsUpdated";
      readonly newProjectsRoot?: string | undefined;
    });

type InternalDiscoveryEvent =
  | {
      readonly type: "editorsResolved";
      readonly editorConfig: {
        readonly availableEditors: ReadonlyArray<EditorId>;
        readonly shellRevealInFileManager?: true;
        readonly shellRevealInFileManagerKind?: FileManagerRevealKind;
      };
    }
  | {
      readonly type: "remoteOpenTargetsResolved";
      readonly targets: ReadonlyArray<RemoteOpenTarget>;
    }
  | {
      readonly type: "directEndpointsResolved";
      readonly endpoints: ReadonlyArray<ServerDirectEndpoint>;
    }
  | {
      readonly type: "scratchRootResolved";
      readonly root: string;
    };

const resolveDiscoveryForConfig = <A, E, R>(
  discovery: Effect.Effect<A, E, R>,
  onTimeout: () => A,
) =>
  discovery.pipe(
    Effect.timeoutOption(CONFIG_DISCOVERY_TIMEOUT),
    Effect.map(Option.getOrElse(onTimeout)),
  );

const resolveAvailableEditorsForConfig = <A, E, R>(
  discovery: Effect.Effect<ReadonlyArray<A>, E, R>,
) => resolveDiscoveryForConfig(discovery, () => []);

const resolveFileManagerRevealKindForConfig = <E, R>(
  discovery: Effect.Effect<FileManagerRevealKind | undefined, E, R>,
) => resolveDiscoveryForConfig(discovery, () => undefined);

const resolveEditorConfig = Effect.fn("ws.resolveEditorConfig")(function* <E, R>(
  availableEditors: ReadonlyArray<EditorId>,
  revealKind: Effect.Effect<FileManagerRevealKind | undefined, E, R>,
) {
  const fileManagerRevealKind = availableEditors.includes("file-manager")
    ? yield* revealKind
    : undefined;
  return {
    availableEditors,
    ...(fileManagerRevealKind === undefined
      ? {}
      : {
          shellRevealInFileManager: true as const,
          shellRevealInFileManagerKind: fileManagerRevealKind,
        }),
  };
});

// Discoveries run side by side so the slowest one, not their sum, bounds the
// server config snapshot. Each degrades on timeout rather than failing it.
export const resolveOpenDiscoveryForConfig = <T, D, E1, R1, E2, R2, E3, R3, E4, R4>(discovery: {
  readonly editors: Effect.Effect<ReadonlyArray<EditorId>, E1, R1>;
  readonly fileManagerRevealKind: Effect.Effect<FileManagerRevealKind | undefined, E2, R2>;
  readonly remoteOpenTargets: Effect.Effect<ReadonlyArray<T>, E3, R3>;
  readonly directEndpoints: Effect.Effect<ReadonlyArray<D>, E4, R4>;
}) =>
  Effect.all(
    {
      editorConfig: resolveAvailableEditorsForConfig(discovery.editors).pipe(
        Effect.flatMap((availableEditors) =>
          resolveEditorConfig(
            availableEditors,
            resolveFileManagerRevealKindForConfig(discovery.fileManagerRevealKind),
          ),
        ),
      ),
      remoteOpenTargets: resolveAvailableEditorsForConfig(discovery.remoteOpenTargets),
      directEndpoints: resolveAvailableEditorsForConfig(discovery.directEndpoints),
    },
    { concurrency: "unbounded" },
  ).pipe(Effect.map(({ editorConfig, ...endpoints }) => ({ ...editorConfig, ...endpoints })));

function applyInternalDiscoveryEvent(
  current: ClientServerConfig,
  event: InternalDiscoveryEvent,
  discoveryDeltas: boolean,
): readonly [ClientServerConfig, ReadonlyArray<ServerConfigStreamEvent>] {
  if (event.type === "editorsResolved") {
    const {
      availableEditors: _editors,
      shellRevealInFileManager: _reveal,
      shellRevealInFileManagerKind: _revealKind,
      ...rest
    } = current;
    const next = { ...rest, ...event.editorConfig };
    return [
      next,
      [
        discoveryDeltas
          ? { version: 1, type: "discoveryUpdated", payload: event.editorConfig }
          : { version: 1, type: "snapshot", config: next },
      ],
    ];
  }
  if (event.type === "remoteOpenTargetsResolved") {
    const next = { ...current, remoteOpenTargets: event.targets };
    return [
      next,
      [
        discoveryDeltas
          ? { version: 1, type: "discoveryUpdated", payload: { remoteOpenTargets: event.targets } }
          : { version: 1, type: "snapshot", config: next },
      ],
    ];
  }
  if (event.type === "directEndpointsResolved") {
    if (JSON.stringify(current.directEndpoints ?? []) === JSON.stringify(event.endpoints)) {
      return [current, []];
    }
    const next = { ...current, directEndpoints: event.endpoints };
    return [
      next,
      [
        discoveryDeltas
          ? { version: 1, type: "discoveryUpdated", payload: { directEndpoints: event.endpoints } }
          : { version: 1, type: "snapshot", config: next },
      ],
    ];
  }
  const next = { ...current, scratchWorkspaceRoot: event.root };
  return [next, [{ version: 1, type: "snapshot", config: next }]];
}

function applyConfigStreamEvent(
  current: ClientServerConfig,
  event: LiveServerConfigStreamEvent | InternalDiscoveryEvent,
  discoveryDeltas: boolean,
): readonly [ClientServerConfig, ReadonlyArray<ServerConfigStreamEvent>] {
  if (
    event.type === "editorsResolved" ||
    event.type === "remoteOpenTargetsResolved" ||
    event.type === "directEndpointsResolved" ||
    event.type === "scratchRootResolved"
  ) {
    return applyInternalDiscoveryEvent(current, event, discoveryDeltas);
  }
  switch (event.type) {
    case "keybindingsUpdated":
      return [{ ...current, ...event.payload }, [event]];
    case "providerStatuses":
      return [{ ...current, providers: event.payload.providers }, [event]];
    case "settingsUpdated": {
      const nextProjectsRoot =
        "newProjectsRoot" in event && event.newProjectsRoot !== undefined
          ? event.newProjectsRoot
          : current.newProjectsRoot;
      const next = {
        ...current,
        settings: event.payload.settings,
        ...(nextProjectsRoot === undefined ? {} : { newProjectsRoot: nextProjectsRoot }),
      };
      const wireEvent: ServerConfigStreamEvent =
        nextProjectsRoot !== current.newProjectsRoot
          ? { version: 1, type: "snapshot", config: next }
          : { version: 1, type: "settingsUpdated", payload: event.payload };
      return [next, [wireEvent]];
    }
    case "updateStateUpdated":
      return [{ ...current, updateState: event.payload.updateState }, [event]];
    default:
      return [current, [event]];
  }
}

function buildLateEditorStream<E, R>(
  config: ClientServerConfig,
  launcher: {
    readonly resolveAvailableEditors: () => Effect.Effect<ReadonlyArray<EditorId>, E, R>;
    readonly resolveFileManagerRevealKind: () => Effect.Effect<
      FileManagerRevealKind | undefined,
      E,
      R
    >;
  },
) {
  return Stream.fromEffect(launcher.resolveAvailableEditors()).pipe(
    Stream.filter(
      (editors) =>
        editors.join() !== config.availableEditors.join() ||
        (editors.includes("file-manager") && config.shellRevealInFileManagerKind === undefined),
    ),
    Stream.mapEffect((editors) =>
      resolveEditorConfig(editors, launcher.resolveFileManagerRevealKind()),
    ),
    Stream.filter(
      (editorConfig) =>
        editorConfig.availableEditors.join() !== config.availableEditors.join() ||
        editorConfig.shellRevealInFileManagerKind !== config.shellRevealInFileManagerKind,
    ),
    Stream.map((editorConfig): InternalDiscoveryEvent => ({
      type: "editorsResolved",
      editorConfig,
    })),
  );
}

function buildLateDiscoveryStream<E1, R1, E2, R2, E3, R3>(
  config: ClientServerConfig,
  launcher: {
    readonly resolveAvailableEditors: () => Effect.Effect<ReadonlyArray<EditorId>, E1, R1>;
    readonly resolveFileManagerRevealKind: () => Effect.Effect<
      FileManagerRevealKind | undefined,
      E1,
      R1
    >;
  },
  remoteOpenTargets: {
    readonly resolveTargets: () => Effect.Effect<ReadonlyArray<RemoteOpenTarget>, E2, R2>;
  },
  directEndpoints: {
    readonly resolve: () => Effect.Effect<ReadonlyArray<ServerDirectEndpoint>, E3, R3>;
  },
  scratchRoot: Effect.Effect<Option.Option<string>>,
) {
  const lateEditorConfig = buildLateEditorStream(config, launcher);
  const lateRemoteTargets = Stream.fromEffect(remoteOpenTargets.resolveTargets()).pipe(
    Stream.filter(
      (targets) => JSON.stringify(targets) !== JSON.stringify(config.remoteOpenTargets ?? []),
    ),
    Stream.map((targets): InternalDiscoveryEvent => ({
      type: "remoteOpenTargetsResolved",
      targets,
    })),
  );
  const lateEndpoints = Stream.fromEffect(directEndpoints.resolve()).pipe(
    Stream.catchCause(() => Stream.empty),
    Stream.map((endpoints): InternalDiscoveryEvent => ({
      type: "directEndpointsResolved",
      endpoints,
    })),
  );
  const lateScratch =
    config.scratchWorkspaceRoot === undefined
      ? Stream.fromEffect(scratchRoot).pipe(
          Stream.catchCause(() => Stream.empty),
          Stream.filter(Option.isSome),
          Stream.map((root): InternalDiscoveryEvent => ({
            type: "scratchRootResolved",
            root: root.value,
          })),
        )
      : Stream.empty;
  return Stream.merge(
    lateEditorConfig,
    Stream.merge(lateRemoteTargets, Stream.merge(lateEndpoints, lateScratch)),
  );
}

export const withLateConfigDiscovery = <E, R>(
  config: ClientServerConfig,
  liveUpdates: Stream.Stream<LiveServerConfigStreamEvent, E, R>,
  launcher: EditorDiscovery,
  remoteOpenTargets: RemoteOpenTargets.RemoteOpenTargets["Service"],
  directEndpoints: Pick<DirectEndpoints.DirectEndpoints["Service"], "resolve">,
  scratchRoot: Effect.Effect<Option.Option<string>> = Effect.succeedNone,
  options?: { readonly discoveryDeltas?: boolean },
) => {
  const discoveryDeltas = options?.discoveryDeltas === true;
  const lateDiscovery = buildLateDiscoveryStream(
    config,
    launcher,
    remoteOpenTargets,
    directEndpoints,
    scratchRoot,
  );
  return Stream.merge(liveUpdates, lateDiscovery).pipe(
    Stream.mapAccum(
      (): ClientServerConfig => config,
      (current, event) => applyConfigStreamEvent(current, event, discoveryDeltas),
    ),
  );
};

export const serverSettingsConfigUpdates = <
  Raw extends { readonly newProjectsDirectory: string },
  E,
  R,
  RRoot = never,
>(
  settingsChanges: Stream.Stream<Raw, E, R>,
  initialNewProjectsDirectory: string,
  redact: (settings: Raw) => ContractServerSettings,
  resolveNamedProjectsRoot: (newProjectsDirectory: string) => Effect.Effect<string, never, RRoot>,
): Stream.Stream<LiveServerConfigStreamEvent, E, R | RRoot> =>
  settingsChanges.pipe(
    Stream.mapAccumEffect(
      () => initialNewProjectsDirectory,
      (lastNewProjectsDirectory, rawSettings) => {
        const settings = redact(rawSettings);
        if (rawSettings.newProjectsDirectory === lastNewProjectsDirectory) {
          return Effect.succeed([
            lastNewProjectsDirectory,
            [{ version: 1 as const, type: "settingsUpdated" as const, payload: { settings } }],
          ] as const);
        }
        return resolveNamedProjectsRoot(rawSettings.newProjectsDirectory).pipe(
          Effect.map(
            (newProjectsRoot) =>
              [
                rawSettings.newProjectsDirectory,
                [
                  {
                    version: 1 as const,
                    type: "settingsUpdated" as const,
                    payload: { settings },
                    newProjectsRoot,
                  },
                ],
              ] as const,
          ),
        );
      },
    ),
  );
