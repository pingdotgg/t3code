import {
  connectionRoutes,
  type ConnectionRoute,
  type ConnectionTarget,
  type EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import {
  mergeExternalEditors,
  REMOTE_CAPABLE_EDITOR_IDS,
  remoteSchemeForEditor,
  type EditorId,
  type EnvironmentId,
  type ExternalEditorDescriptor,
  type PluginEditorDescriptor,
  type RemoteOpenTarget,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { useAtomValue } from "@effect/atom-react";

import { browserClientOs, type BrowserIdentity } from "~/connection/clientMetadata";
import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { isLoopbackHostname } from "~/environments/primary/target";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { environmentPresentations } from "~/state/presentation";
import { hostEnvironmentIdAtom } from "~/state/primaryEnvironment";

export interface RemoteOpenHost {
  readonly kind: "ssh-alias" | RemoteOpenTarget["kind"];
  readonly host: string;
  readonly username?: string;
}

export type RemoteOpenState =
  | { readonly mode: "local-exec" }
  | { readonly mode: "remote-links"; readonly host: RemoteOpenHost }
  | { readonly mode: "remote-unavailable" };

export type RemoteOpenMode = RemoteOpenState["mode"];

export interface RemoteOpenResolution {
  readonly state: RemoteOpenState;
  readonly isResolved: boolean;
}

const LOCAL_EXEC: RemoteOpenState = { mode: "local-exec" };
const REMOTE_UNAVAILABLE: RemoteOpenState = { mode: "remote-unavailable" };
const UNRESOLVED_REMOTE_OPEN: RemoteOpenResolution = {
  state: LOCAL_EXEC,
  isResolved: false,
};

function parseHostname(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

function firstSshTarget(routes: ReadonlyArray<ConnectionRoute>) {
  for (const route of routes) {
    const profile = Option.getOrNull(route.profile);
    if (profile?._tag === "SshConnectionProfile" && profile.target.alias.length > 0) {
      return profile.target;
    }
  }
  return null;
}

export function resolveRemoteOpenState(input: {
  readonly target: ConnectionTarget | null;
  /** The environment's saved routes, preferred route first. */
  readonly routes: ReadonlyArray<ConnectionRoute>;
  readonly remoteOpenTargets: ReadonlyArray<RemoteOpenTarget> | undefined;
  readonly isDesktopRenderer: boolean;
  readonly hostEnvironmentId: string | null;
}): RemoteOpenState {
  const { target } = input;
  if (target === null || target.environmentId === input.hostEnvironmentId) {
    return LOCAL_EXEC;
  }
  if (target._tag === "PrimaryConnectionTarget") {
    // Desktop owns its primary even at a non-loopback WSL2 NAT address.
    if (input.isDesktopRenderer) {
      return LOCAL_EXEC;
    }
    const hostname = parseHostname(target.httpBaseUrl);
    if (hostname !== null && isLoopbackHostname(hostname)) {
      return LOCAL_EXEC;
    }
  } else if (isDesktopLocalConnectionTarget(target)) {
    return LOCAL_EXEC;
  }

  const sshTarget = firstSshTarget(input.routes);
  if (sshTarget !== null) {
    const { alias } = sshTarget;
    const userSeparator = alias.lastIndexOf("@");
    const host = userSeparator === -1 ? alias : alias.slice(userSeparator + 1);
    const username =
      sshTarget.username?.trim() || (userSeparator === -1 ? null : alias.slice(0, userSeparator));
    return {
      mode: "remote-links",
      host: {
        kind: "ssh-alias",
        host,
        ...(username === null ? {} : { username }),
      },
    };
  }
  const advertised = input.remoteOpenTargets?.[0];
  if (advertised !== undefined) {
    return { mode: "remote-links", host: advertised };
  }
  return REMOTE_UNAVAILABLE;
}

function remoteOpenStatesEqual(previous: RemoteOpenState, next: RemoteOpenState): boolean {
  if (previous.mode !== next.mode) return false;
  if (previous.mode !== "remote-links" || next.mode !== "remote-links") return true;
  return (
    previous.host.kind === next.host.kind &&
    previous.host.host === next.host.host &&
    previous.host.username === next.host.username
  );
}

// Config pushes recreate presentations; preserve equal resolutions to avoid re-rendering file links.
const remoteOpenResolutionAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): RemoteOpenResolution => {
    const presentation = get(environmentPresentations.presentationAtom(environmentId));
    const entry = presentation?.entry ?? null;
    if (entry === null) {
      return UNRESOLVED_REMOTE_OPEN;
    }
    const next: RemoteOpenResolution = {
      state: resolveRemoteOpenState({
        target: entry.target,
        routes: connectionRoutes(entry),
        remoteOpenTargets: presentation?.serverConfig?.remoteOpenTargets,
        isDesktopRenderer: window.desktopBridge !== undefined,
        hostEnvironmentId: get(hostEnvironmentIdAtom),
      }),
      isResolved: true,
    };
    const previous = Option.getOrNull(get.self<RemoteOpenResolution>());
    return previous !== null &&
      previous.isResolved &&
      remoteOpenStatesEqual(previous.state, next.state)
      ? previous
      : next;
  }).pipe(Atom.withLabel(`remote-open-resolution:${environmentId}`)),
);

const UNRESOLVED_REMOTE_OPEN_ATOM = Atom.make(UNRESOLVED_REMOTE_OPEN);
const EMPTY_ENVIRONMENT_PRESENTATION_ATOM = Atom.make<EnvironmentPresentation | null>(null);

export function useRemoteOpenResolution(environmentId: EnvironmentId | null): RemoteOpenResolution {
  return useAtomValue(
    environmentId === null ? UNRESOLVED_REMOTE_OPEN_ATOM : remoteOpenResolutionAtom(environmentId),
  );
}

export function useRemoteOpenState(environmentId: EnvironmentId | null): RemoteOpenState {
  return useRemoteOpenResolution(environmentId).state;
}

const REMOTE_FALLBACK_EDITORS: ReadonlyArray<EditorId> = ["vscode"];

// Phone and tablet browsers have no desktop editor to receive a vscode:// remote link.
export function remoteFallbackEditors(identity: BrowserIdentity): ReadonlyArray<EditorId> {
  const os = browserClientOs(identity);
  return os === "iOS" || os === "Android" ? [] : REMOTE_FALLBACK_EDITORS;
}

function pluginEditorsEqual(
  left: ReadonlyArray<PluginEditorDescriptor>,
  right: ReadonlyArray<PluginEditorDescriptor>,
): boolean {
  if (left.length !== right.length) return false;
  return left.every((editor, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      editor.pluginId === other.pluginId &&
      editor.id === other.id &&
      editor.label === other.label &&
      editor.launchStyle === other.launchStyle &&
      editor.remoteScheme === other.remoteScheme &&
      editor.jetbrainsProductCode === other.jetbrainsProductCode &&
      editor.commands.length === other.commands.length &&
      editor.commands.every((cmd, cmdIndex) => cmd === other.commands[cmdIndex])
    );
  });
}

// Probed once per connected plugin editor set: installed editors rarely change, and probing spawns processes.
const allPluginEditorsAtom = Atom.make((get): ReadonlyArray<PluginEditorDescriptor> => {
  const presentations = get(environmentPresentations.presentationsAtom);
  const byId = new Map<string, PluginEditorDescriptor>();
  for (const presentation of presentations.values()) {
    for (const editor of presentation.serverConfig?.pluginEditors ?? []) {
      const existing = byId.get(editor.id);
      if (
        existing === undefined ||
        (remoteSchemeForEditor(existing) === undefined &&
          remoteSchemeForEditor(editor) !== undefined)
      ) {
        byId.set(editor.id, editor);
      }
    }
  }
  const next = Array.from(byId.values());
  const previous = Option.getOrNull(get.self<ReadonlyArray<PluginEditorDescriptor>>());
  return previous !== null && pluginEditorsEqual(previous, next) ? previous : next;
}).pipe(Atom.withLabel("all-plugin-editors"));

const pluginRemoteEditorIds = (
  editors: ReadonlyArray<ExternalEditorDescriptor>,
): ReadonlyArray<EditorId> =>
  editors.flatMap((editor) => (remoteSchemeForEditor(editor) !== undefined ? [editor.id] : []));

export const remoteCapableEditorsAtom = Atom.make((get): ReadonlyArray<EditorId> => {
  const pluginEditors = get(allPluginEditorsAtom);
  const pluginRemoteIds = new Set(pluginRemoteEditorIds(pluginEditors));
  const fallback = remoteFallbackEditors(navigator);
  const bridge = window.desktopBridge;
  if (bridge !== undefined) {
    let cancelled = false;
    get.addFinalizer(() => {
      cancelled = true;
    });
    const syncAndProbe = async () => {
      try {
        await bridge.setPluginEditors?.(pluginEditors);
      } catch {
        // Older desktop bridges may ignore plugin syncing; probing built-ins still proceeds.
      }
      if (cancelled) return;
      const ids = await bridge.probeRemoteEditors();
      if (cancelled) return;
      const remoteCapable = ids.filter(
        (id) => REMOTE_CAPABLE_EDITOR_IDS.includes(id) || pluginRemoteIds.has(id),
      );
      get.setSelf(remoteCapable);
    };
    void syncAndProbe().catch(() => undefined);
    const previous = Option.getOrNull(get.self<ReadonlyArray<EditorId>>());
    return previous !== null
      ? previous.filter((id) => REMOTE_CAPABLE_EDITOR_IDS.includes(id) || pluginRemoteIds.has(id))
      : fallback;
  }
  const os = browserClientOs(navigator);
  if (os === "iOS" || os === "Android") return [];
  return Array.from(new Set([...fallback, ...pluginRemoteIds]));
}).pipe(Atom.keepAlive, Atom.withLabel("remote-capable-editors"));

export function resolveRemoteCapableEditorsForEnvironment(input: {
  readonly probed: ReadonlyArray<EditorId>;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly envPluginEditors?: ReadonlyArray<PluginEditorDescriptor> | undefined;
  readonly isDesktopRenderer: boolean;
  readonly fallbackEditors: ReadonlyArray<EditorId>;
  readonly isMobileBrowser: boolean;
}): ReadonlyArray<EditorId> {
  const envRemoteIds = new Set(
    input.environmentId == null ? [] : pluginRemoteEditorIds(input.envPluginEditors ?? []),
  );
  if (input.isDesktopRenderer) {
    // Only offer plugin editors allowed for this specific environment (plus built-ins).
    return input.probed.filter(
      (id) => REMOTE_CAPABLE_EDITOR_IDS.includes(id) || envRemoteIds.has(id),
    );
  }
  if (input.isMobileBrowser) return [];
  return Array.from(new Set([...input.fallbackEditors, ...envRemoteIds]));
}

export function useRemoteCapableEditors(
  environmentId?: EnvironmentId | null,
): ReadonlyArray<EditorId> {
  const probed = useAtomValue(remoteCapableEditorsAtom);
  const presentation = useAtomValue(
    environmentId
      ? environmentPresentations.presentationAtom(environmentId)
      : EMPTY_ENVIRONMENT_PRESENTATION_ATOM,
  );
  const os = browserClientOs(navigator);
  return resolveRemoteCapableEditorsForEnvironment({
    probed,
    environmentId,
    envPluginEditors: presentation?.serverConfig?.pluginEditors,
    isDesktopRenderer: window.desktopBridge !== undefined,
    fallbackEditors: remoteFallbackEditors(navigator),
    isMobileBrowser: os === "iOS" || os === "Android",
  });
}

export function mergeExternalEditorsForConfig(
  pluginEditors: ReadonlyArray<PluginEditorDescriptor> | undefined,
): ReadonlyArray<ExternalEditorDescriptor> {
  return mergeExternalEditors(pluginEditors);
}

/** Resolves false when the desktop refuses the URL, including unsupported editor schemes. */
export async function openRemoteEditorUrl(url: string): Promise<boolean> {
  const bridge = window.desktopBridge;
  if (bridge !== undefined) {
    try {
      return await bridge.openExternal(url);
    } catch {
      return false;
    }
  }
  window.location.assign(url);
  return true;
}

const REMOTE_OPEN_HINT_KEY = "t3code:remote-open-hint-seen";

export function useRemoteOpenHint(): readonly [seen: boolean, markSeen: () => void] {
  const [seen, setSeen] = useLocalStorage(REMOTE_OPEN_HINT_KEY, false, Schema.Boolean);
  return [seen, () => setSeen(true)] as const;
}
