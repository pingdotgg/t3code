import type { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  WS_METHODS,
  type EnvironmentId,
  type McpAppPageOpened,
  type McpAppPagesChangedEvent,
  type ServerSettings,
} from "@t3tools/contracts";

type McpAppOpenPageResult = McpAppPageOpened;
import { readMcpAppReference } from "@t3tools/shared/mcpApp";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react";

import { connectionAtomRuntime } from "../connection/runtime";
import { m } from "../i18n/messages";
import { serverEnvironment } from "../state/server";
import { nextFramePool, pageAppId, poolKey, type PooledPageFrame } from "./framePool";

export interface McpAppPageOpenDescriptor {
  readonly environmentId: EnvironmentId;
  readonly connection: string;
  readonly pageTool: string;
  readonly rowId: string | null;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly reloadGeneration: number;
}

export type McpAppPageOpenOutcome =
  | { readonly _tag: "Ready"; readonly frame: Omit<PooledPageFrame, "lastUsed"> }
  | { readonly _tag: "Failed"; readonly message: string };

export const encodeMcpAppPageOpenKey = (descriptor: McpAppPageOpenDescriptor): string =>
  JSON.stringify([
    descriptor.environmentId,
    descriptor.connection,
    descriptor.pageTool,
    descriptor.rowId,
    descriptor.arguments,
    descriptor.reloadGeneration,
  ]);

const decodeMcpAppPageOpenKey = (key: string): McpAppPageOpenDescriptor => {
  const [environmentId, connection, pageTool, rowId, args, reloadGeneration] = JSON.parse(key) as [
    EnvironmentId,
    string,
    string,
    string | null,
    Readonly<Record<string, unknown>>,
    number,
  ];
  return {
    environmentId,
    connection,
    pageTool,
    rowId,
    arguments: args,
    reloadGeneration,
  };
};

const OPEN_PAGE_IDLE_TTL = "5 minutes";

/** Which server feeds an environment's app pages, and how T3 reaches it. */
export function mcpAppPagesConnectionKey(settings: ServerSettings): string {
  const { server } = settings.mcpAppPages;
  return JSON.stringify([server, settings.mcpServers[server] ?? null]);
}

export function createMcpAppPagesAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
  /** An environment's settings; pages re-list when its pages server or hide list changes. */
  settingsValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerSettings | null>,
  options: {
    readonly executeOpenPage?: (
      registry: AtomRegistry.AtomRegistry,
      input: {
        readonly environmentId: EnvironmentId;
        readonly input: {
          readonly pageTool: string;
          readonly arguments: Readonly<Record<string, unknown>>;
        };
      },
    ) => Promise<AsyncResult.AsyncResult<McpAppOpenPageResult, unknown>>;
  } = {},
) {
  const appChanges = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(0).pipe(
      Atom.keepAlive,
      Atom.withLabel(`environment-data:mcp-apps:app-changes:${environmentId}`),
    ),
  );
  const pagesConfig = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const changes = get(appChanges(environmentId));
      const settings = get(settingsValueAtom(environmentId));
      if (settings === null) return null;
      return JSON.stringify([
        mcpAppPagesConnectionKey(settings),
        settings.mcpAppPages.hidden,
        changes,
      ]);
    }).pipe(Atom.withLabel(`environment-data:mcp-apps:pages-config:${environmentId}`)),
  );
  const openPage = createEnvironmentRpcCommand(runtime, {
    label: "environment-command:mcp-apps:open-page",
    tag: WS_METHODS.mcpAppsOpenPage,
  });
  const framePool = Atom.make<ReadonlyArray<PooledPageFrame>>([]).pipe(
    Atom.keepAlive,
    Atom.withLabel("mcp-app-pages:frame-pool"),
  );
  const reloadGeneration = Atom.family((pagePoolKey: string) =>
    Atom.make(0).pipe(
      Atom.keepAlive,
      Atom.withLabel(`mcp-app-pages:reload-generation:${pagePoolKey}`),
    ),
  );
  const refreshGeneration = Atom.family((pagePoolKey: string) =>
    Atom.make(0).pipe(
      Atom.keepAlive,
      Atom.withLabel(`mcp-app-pages:refresh-generation:${pagePoolKey}`),
    ),
  );
  const activePoolKeyAtom = Atom.make<string | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel("mcp-app-pages:active-pool-key"),
  );
  const stalePages = Atom.make<ReadonlyArray<string>>([]).pipe(
    Atom.keepAlive,
    Atom.withLabel("mcp-app-pages:stale-pages"),
  );

  const clearStale = (registry: AtomRegistry.AtomRegistry, pagePoolKey: string) => {
    registry.update(stalePages, (current) =>
      current.includes(pagePoolKey) ? current.filter((key) => key !== pagePoolKey) : current,
    );
  };

  const refreshInPlace = (registry: AtomRegistry.AtomRegistry, pagePoolKey: string) => {
    clearStale(registry, pagePoolKey);
    registry.update(refreshGeneration(pagePoolKey), (count) => count + 1);
  };

  const applyPagesChanged = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    event: McpAppPagesChangedEvent,
  ) => {
    registry.update(appChanges(environmentId), (count) => count + 1);
    const activeKey = registry.get(activePoolKeyAtom);
    const pool = registry.get(framePool);
    const matchingKeys: Array<string> = [];
    for (const entry of pool) {
      if (entry.environmentId !== environmentId) continue;
      if (event.app !== undefined && pageAppId(entry.pageTool) !== event.app) continue;
      matchingKeys.push(poolKey(entry));
    }
    if (matchingKeys.length === 0) return;

    const toMarkStale: Array<string> = [];
    for (const key of matchingKeys) {
      if (key === activeKey) {
        refreshInPlace(registry, key);
      } else {
        toMarkStale.push(key);
      }
    }
    if (toMarkStale.length > 0) {
      registry.update(stalePages, (current) => {
        const additions = toMarkStale.filter((key) => !current.includes(key));
        return additions.length === 0 ? current : [...current, ...additions];
      });
    }
  };

  const activePageTracker = Atom.family((pagePoolKey: string) =>
    Atom.make((get) => {
      if (pagePoolKey === "") return null;
      get.registry.set(activePoolKeyAtom, pagePoolKey);
      if (get.registry.get(stalePages).includes(pagePoolKey)) {
        refreshInPlace(get.registry, pagePoolKey);
      }
      get.addFinalizer(() => {
        try {
          if (get.registry.get(activePoolKeyAtom) === pagePoolKey) {
            get.registry.set(activePoolKeyAtom, null);
          }
        } catch {
          // Registry is already being disposed.
        }
      });
      return pagePoolKey;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`mcp-app-pages:active-tracker:${pagePoolKey}`)),
  );

  const pagesChangedStream = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:mcp-apps:pages-changed",
    tag: WS_METHODS.mcpAppsPagesChanged,
  });

  const pagesChangedListener = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      let lastEvent: McpAppPagesChangedEvent | undefined;
      get.subscribe(
        pagesChangedStream({ environmentId, input: {} }),
        (result) => {
          if (result._tag !== "Success") return;
          if (result.value === lastEvent) return;
          lastEvent = result.value;
          applyPagesChanged(get.registry, environmentId, result.value);
        },
        { immediate: true },
      );
      return null;
    }).pipe(Atom.withLabel(`environment-data:mcp-apps:pages-changed-listener:${environmentId}`)),
  );

  // One atom/fiber per (environment, connection, page, row, args, reloadGeneration).
  // Kept alive across page switches via idle TTL so a late answer pools instead of firing a duplicate tool call.
  const openedPage = Atom.family((key: string) =>
    Atom.make((get) =>
      Effect.promise(async (): Promise<McpAppPageOpenOutcome> => {
        const descriptor = decodeMcpAppPageOpenKey(key);
        const invoke =
          options.executeOpenPage ??
          ((registry, input) =>
            runAtomCommand(registry, openPage, input, { reportFailure: false }));
        const result = await invoke(get.registry, {
          environmentId: descriptor.environmentId,
          input: { pageTool: descriptor.pageTool, arguments: descriptor.arguments },
        });
        if (result._tag !== "Success") {
          const error = result._tag === "Failure" ? squashAtomCommandFailure(result) : null;
          return {
            _tag: "Failed",
            message:
              error instanceof Error
                ? error.message
                : error === null
                  ? m(msg("Could not open app page."))
                  : String(error),
          };
        }
        const document = readMcpAppReference(result.value.document);
        if (document === undefined) {
          return {
            _tag: "Failed",
            message: m(msg("The server answered without an app document.")),
          };
        }
        const frame: Omit<PooledPageFrame, "lastUsed"> = {
          environmentId: descriptor.environmentId,
          connection: descriptor.connection,
          pageTool: descriptor.pageTool,
          rowId: descriptor.rowId,
          document,
          toolCall: result.value.toolCall,
          refreshGeneration: descriptor.reloadGeneration,
        };
        const keyForPool = poolKey(frame);
        const currentGeneration =
          get.registry.get(reloadGeneration(keyForPool)) +
          get.registry.get(refreshGeneration(keyForPool));
        // Ignore stale open results superseded by an explicit reload or newer refresh.
        if (descriptor.reloadGeneration !== currentGeneration) {
          return { _tag: "Ready", frame };
        }
        clearStale(get.registry, keyForPool);
        get.registry.update(framePool, (current) =>
          nextFramePool(current, frame, new Set(current.map(poolKey))),
        );
        return { _tag: "Ready", frame };
      }),
    ).pipe(Atom.setIdleTTL(OPEN_PAGE_IDLE_TTL), Atom.withLabel(`mcp-app-pages:opened-page:${key}`)),
  );

  const idleOpenResultAtom = Atom.make(AsyncResult.initial<McpAppPageOpenOutcome, never>()).pipe(
    Atom.keepAlive,
    Atom.withLabel("mcp-app-pages:opened-page:idle"),
  );

  const reopen = (registry: AtomRegistry.AtomRegistry, pagePoolKey: string | null) => {
    if (pagePoolKey === null) return;
    clearStale(registry, pagePoolKey);
    registry.update(framePool, (current) =>
      current.filter((entry) => poolKey(entry) !== pagePoolKey),
    );
    registry.update(reloadGeneration(pagePoolKey), (count) => count + 1);
  };

  return {
    /**
     * An environment's app pages. Keyed by environment, so two environments on one endpoint never
     * share an answer. A denial is an answer, not a failure, so nothing retries it on its own.
     */
    pages: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:mcp-apps:pages",
      tag: WS_METHODS.mcpAppsListPages,
      refreshTrigger: ({ environmentId }) => pagesConfig(environmentId),
    }),
    /** Bump after a page's tool that is not read-only succeeds, so pages re-list their rows. */
    appChanges,
    openPage,
    framePool,
    reloadGeneration,
    refreshGeneration,
    stalePages,
    activePoolKeyAtom,
    activePageTracker,
    pagesChangedListener,
    applyPagesChanged,
    refreshInPlace,
    openedPage,
    idleOpenResultAtom,
    reopen,
  };
}

export const mcpAppPages = createMcpAppPagesAtoms(
  connectionAtomRuntime,
  serverEnvironment.settingsValueAtom,
);
