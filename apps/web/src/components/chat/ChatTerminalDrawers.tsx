import type { ResolvedKeybindingsConfig, ScopedThreadRef } from "@t3tools/contracts";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import {
  createContext,
  type ReactNode,
  type RefObject,
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { useShallow } from "zustand/react/shallow";
import { useComposerDraftStore } from "../../composerDraftStore";
import { FileMetadataThreadContext } from "../../hooks/FileMetadataThreadProvider";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { TerminalContextSelection } from "../../lib/terminalContext";
import { usePanelAnimationSettings, usePanelPresence } from "../../panelAnimations";
import { appAtomRegistry, peekMountedAtom } from "../../rpc/atomRegistry";
import { useThreadRefs } from "../../state/entities";
import { environmentShell } from "../../state/shell";
import { threadFamilies } from "../../state/threads";
import { useTerminalUiStateStore } from "../../terminalUiStateStore";
import {
  MAX_HIDDEN_MOUNTED_TERMINAL_THREADS,
  reconcileMountedTerminalThreadIds,
} from "../ChatView.logic";
import {
  PersistentThreadTerminalDrawer,
  type PersistentTerminalLaunchContext,
} from "../PersistentThreadTerminals";

interface ChatTerminalDrawersProps {
  readonly activeThreadKey: string | null;
  readonly activeTerminalOpen: boolean;
  readonly composerHeight: number;
  readonly launchContext: PersistentTerminalLaunchContext | null;
  readonly splitShortcutLabel: string | undefined;
  readonly splitVerticalShortcutLabel: string | undefined;
  readonly newShortcutLabel: string | undefined;
  readonly closeShortcutLabel: string | undefined;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly onAddTerminalContext: (selection: TerminalContextSelection) => void;
}

interface ActiveTerminalDrawerRegistration extends ChatTerminalDrawersProps {
  readonly token: symbol;
  readonly slotElement: HTMLDivElement;
  readonly activeThreadKey: string;
}

interface TerminalDrawerHostStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => ActiveTerminalDrawerRegistration | null;
  readonly register: (registration: ActiveTerminalDrawerRegistration) => void;
  readonly unregister: (token: symbol) => void;
}

const EMPTY_KEYBINDINGS: ResolvedKeybindingsConfig = [];
const NOOP_ADD_TERMINAL_CONTEXT = () => {};

function createTerminalDrawerHostStore(): TerminalDrawerHostStore {
  let active: ActiveTerminalDrawerRegistration | null = null;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => active,
    register: (registration) => {
      active = registration;
      notify();
    },
    unregister: (token) => {
      if (active?.token !== token) return;
      active = null;
      notify();
    },
  };
}

const ChatTerminalDrawerHostContext = createContext<TerminalDrawerHostStore | null>(null);

function isOffShellServerThread(ref: ScopedThreadRef): boolean {
  const result = Option.getOrNull(peekMountedAtom(environmentShell.stateAtom(ref.environmentId)));
  if (result === null) return false;
  const shellState = AsyncResult.getOrElse(result, () => null);
  if (shellState === null || Option.isNone(shellState.snapshot)) return false;
  return !shellState.snapshot.value.threads.some((thread) => thread.id === ref.threadId);
}

function TerminalThreadFamilyRetention({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const { environmentId, threadId } = threadRef;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retains an off-shell thread's family while its persistent terminal drawer stays mounted outside Activity
  useEffect(
    () => threadFamilies.mount(appAtomRegistry, environmentId, threadId),
    [environmentId, threadId],
  );
  return null;
}

function useReconciledTerminalDrawerThreadKeys(
  activeThreadKey: string | null,
  activeTerminalOpen: boolean,
): {
  readonly mountedThreadKeys: ReadonlyArray<string>;
  readonly draftThreadKeys: ReadonlyArray<string>;
} {
  const openTerminalThreadKeys = useTerminalUiStateStore(
    useShallow((state) =>
      Object.entries(state.terminalUiStateByThreadKey).flatMap(
        ([nextThreadKey, nextTerminalUiState]) =>
          nextTerminalUiState.terminalOpen ? [nextThreadKey] : [],
      ),
    ),
  );
  const serverThreadRefs = useThreadRefs();
  const draftThreadKeys = useComposerDraftStore(
    useShallow((store) =>
      Object.values(store.draftThreadsByThreadKey).map((draftThread) =>
        scopedThreadKey(scopeThreadRef(draftThread.environmentId, draftThread.threadId)),
      ),
    ),
  );
  const { active: panelAnimationsActive, durationMs: panelAnimationDurationMs } =
    usePanelAnimationSettings();
  const activeTerminalDrawerPresence = usePanelPresence(
    Boolean(activeThreadKey && activeTerminalOpen),
    true,
    panelAnimationsActive,
    activeThreadKey,
    panelAnimationDurationMs,
  );
  const [mountedTerminalThreadKeys, setMountedTerminalThreadKeys] = useState<string[]>([]);
  const existingOpenTerminalThreadKeys = (() => {
    const existingThreadKeys = new Set<string>([
      ...serverThreadRefs.map(scopedThreadKey),
      ...draftThreadKeys,
    ]);
    return openTerminalThreadKeys.filter((nextThreadKey) => existingThreadKeys.has(nextThreadKey));
  })();
  const reconciledMountedTerminalThreadKeys = reconcileMountedTerminalThreadIds({
    currentThreadIds: mountedTerminalThreadKeys,
    openThreadIds: existingOpenTerminalThreadKeys,
    activeThreadId: activeThreadKey,
    activeThreadTerminalOpen: activeTerminalDrawerPresence.present,
    maxHiddenThreadCount: MAX_HIDDEN_MOUNTED_TERMINAL_THREADS,
  });
  if (
    reconciledMountedTerminalThreadKeys.length !== mountedTerminalThreadKeys.length ||
    reconciledMountedTerminalThreadKeys.some(
      (threadKey, index) => threadKey !== mountedTerminalThreadKeys[index],
    )
  ) {
    setMountedTerminalThreadKeys(reconciledMountedTerminalThreadKeys);
  }
  return {
    mountedThreadKeys: reconciledMountedTerminalThreadKeys,
    draftThreadKeys,
  };
}

interface TerminalPortalEntry {
  readonly container: HTMLDivElement;
  readonly threadRef: ScopedThreadRef;
}

function reconcilePortalEntries(
  current: ReadonlyMap<string, TerminalPortalEntry>,
  threadKeys: ReadonlyArray<string>,
): ReadonlyMap<string, TerminalPortalEntry> {
  const unchanged =
    threadKeys.length === current.size && threadKeys.every((threadKey) => current.has(threadKey));
  if (unchanged) return current;
  const next = new Map<string, TerminalPortalEntry>();
  for (const threadKey of threadKeys) {
    const existing = current.get(threadKey);
    if (existing) {
      next.set(threadKey, existing);
      continue;
    }
    const threadRef = parseScopedThreadKey(threadKey);
    if (!threadRef) continue;
    next.set(threadKey, { container: document.createElement("div"), threadRef });
  }
  return next;
}

function TerminalDrawerContainerSync({
  entries,
  registration,
  parkingRef,
}: {
  readonly entries: ReadonlyMap<string, TerminalPortalEntry>;
  readonly registration: ActiveTerminalDrawerRegistration | null;
  readonly parkingRef: RefObject<HTMLDivElement | null>;
}) {
  const attachedContainersRef = useRef<Set<HTMLDivElement>>(new Set());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reparents each drawer's stable portal container between the active thread's slot and hidden parking before drawer layout effects run
  useLayoutEffect(() => {
    const parking = parkingRef.current;
    const nextContainers = new Set<HTMLDivElement>();
    for (const entry of entries.values()) {
      nextContainers.add(entry.container);
    }
    for (const previous of attachedContainersRef.current) {
      if (!nextContainers.has(previous)) {
        previous.remove();
      }
    }
    attachedContainersRef.current = nextContainers;
    for (const [threadKey, entry] of entries) {
      const targetParent =
        registration !== null &&
        registration.activeThreadKey === threadKey &&
        registration.slotElement.isConnected
          ? registration.slotElement
          : parking;
      if (targetParent && entry.container.parentNode !== targetParent) {
        targetParent.appendChild(entry.container);
      }
    }
  }, [entries, parkingRef, registration]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- removes detached drawer portal containers when the chat layout host unmounts
  useLayoutEffect(
    () => () => {
      for (const container of attachedContainersRef.current) {
        container.remove();
      }
      attachedContainersRef.current.clear();
    },
    [],
  );

  return null;
}

function HostedChatTerminalDrawers({
  store,
  expectedActiveThreadKey,
}: {
  readonly store: TerminalDrawerHostStore;
  readonly expectedActiveThreadKey: string | null;
}) {
  const registration = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const parkingRef = useRef<HTMLDivElement | null>(null);
  const expectedActiveTerminalOpen = useTerminalUiStateStore((state) =>
    expectedActiveThreadKey === null
      ? false
      : state.terminalUiStateByThreadKey[expectedActiveThreadKey]?.terminalOpen === true,
  );
  const effectiveActiveThreadKey = registration?.activeThreadKey ?? expectedActiveThreadKey;
  const effectiveActiveTerminalOpen =
    registration !== null ? registration.activeTerminalOpen : expectedActiveTerminalOpen;
  const { mountedThreadKeys, draftThreadKeys } = useReconciledTerminalDrawerThreadKeys(
    effectiveActiveThreadKey,
    effectiveActiveTerminalOpen,
  );
  const draftThreadKeySet = new Set(draftThreadKeys);
  const [portalEntries, setPortalEntries] = useState<ReadonlyMap<string, TerminalPortalEntry>>(
    () => new Map(),
  );
  const validMountedThreadKeys = mountedThreadKeys.filter(
    (threadKey) => portalEntries.has(threadKey) || parseScopedThreadKey(threadKey) !== null,
  );
  const activePortalEntries = reconcilePortalEntries(portalEntries, validMountedThreadKeys);
  if (activePortalEntries !== portalEntries) {
    setPortalEntries(activePortalEntries);
  }

  return (
    <>
      <div ref={parkingRef} hidden aria-hidden="true" />
      <TerminalDrawerContainerSync
        entries={activePortalEntries}
        registration={registration}
        parkingRef={parkingRef}
      />
      {validMountedThreadKeys.flatMap((mountedThreadKey) => {
        const entry = activePortalEntries.get(mountedThreadKey);
        if (!entry) return [];
        const retainFamily =
          !draftThreadKeySet.has(mountedThreadKey) && isOffShellServerThread(entry.threadRef);
        return retainFamily
          ? [
              <TerminalThreadFamilyRetention
                key={`family:${mountedThreadKey}`}
                threadRef={entry.threadRef}
              />,
            ]
          : [];
      })}
      {validMountedThreadKeys.flatMap((mountedThreadKey) => {
        const entry = activePortalEntries.get(mountedThreadKey);
        if (!entry) return [];
        const isRegisteredActive =
          registration !== null && registration.activeThreadKey === mountedThreadKey;
        return [
          createPortal(
            <FileMetadataThreadContext value={entry.threadRef}>
              <PersistentThreadTerminalDrawer
                threadRef={entry.threadRef}
                threadId={entry.threadRef.threadId}
                active={isRegisteredActive}
                composerHeight={isRegisteredActive ? registration.composerHeight : 0}
                launchContext={isRegisteredActive ? registration.launchContext : null}
                splitShortcutLabel={
                  isRegisteredActive ? registration.splitShortcutLabel : undefined
                }
                splitVerticalShortcutLabel={
                  isRegisteredActive ? registration.splitVerticalShortcutLabel : undefined
                }
                newShortcutLabel={isRegisteredActive ? registration.newShortcutLabel : undefined}
                closeShortcutLabel={
                  isRegisteredActive ? registration.closeShortcutLabel : undefined
                }
                keybindings={isRegisteredActive ? registration.keybindings : EMPTY_KEYBINDINGS}
                onAddTerminalContext={
                  isRegisteredActive ? registration.onAddTerminalContext : NOOP_ADD_TERMINAL_CONTEXT
                }
              />
            </FileMetadataThreadContext>,
            entry.container,
            mountedThreadKey,
          ),
        ];
      })}
    </>
  );
}

/**
 * Hosts persistent terminal drawers outside `<Activity>` boundaries so switching warm threads
 * hides terminals instead of running effect cleanups that dispose Ghostty instances.
 */
export function ChatTerminalDrawerHost({
  expectedActiveThreadKey,
  children,
}: {
  readonly expectedActiveThreadKey: string | null;
  readonly children: ReactNode;
}) {
  const [store] = useState(createTerminalDrawerHostStore);
  return (
    <ChatTerminalDrawerHostContext value={store}>
      {children}
      <HostedChatTerminalDrawers store={store} expectedActiveThreadKey={expectedActiveThreadKey} />
    </ChatTerminalDrawerHostContext>
  );
}

function HostedChatTerminalDrawerSlot(
  props: ChatTerminalDrawersProps & { readonly host: TerminalDrawerHostStore },
) {
  const {
    host,
    activeThreadKey,
    activeTerminalOpen,
    composerHeight,
    launchContext,
    splitShortcutLabel,
    splitVerticalShortcutLabel,
    newShortcutLabel,
    closeShortcutLabel,
    keybindings,
    onAddTerminalContext,
  } = props;
  const [slotToken] = useState(() => Symbol("chat-terminal-drawer-slot"));
  const slotElementRef = useRef<HTMLDivElement | null>(null);

  const attachSlot = useStableCallback((node: HTMLDivElement | null) => {
    slotElementRef.current = node;
    if (node === null) {
      host.unregister(slotToken);
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes this visible thread's drawer slot and props to the persistent host outside Activity
  useLayoutEffect(() => {
    const slotElement = slotElementRef.current;
    if (!slotElement || !activeThreadKey) {
      host.unregister(slotToken);
      return;
    }
    host.register({
      token: slotToken,
      slotElement,
      activeThreadKey,
      activeTerminalOpen,
      composerHeight,
      launchContext,
      splitShortcutLabel,
      splitVerticalShortcutLabel,
      newShortcutLabel,
      closeShortcutLabel,
      keybindings,
      onAddTerminalContext,
    });
  }, [
    activeTerminalOpen,
    activeThreadKey,
    closeShortcutLabel,
    composerHeight,
    host,
    keybindings,
    launchContext,
    newShortcutLabel,
    onAddTerminalContext,
    slotToken,
    splitShortcutLabel,
    splitVerticalShortcutLabel,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- unregisters this thread's drawer slot when hidden by Activity or unmounted
  useLayoutEffect(() => () => host.unregister(slotToken), [host, slotToken]);

  return (
    <div
      ref={attachSlot}
      className="shrink-0"
      data-chat-terminal-drawer-slot={activeThreadKey ?? undefined}
    />
  );
}

function InlineChatTerminalDrawers(props: ChatTerminalDrawersProps) {
  const { activeThreadKey } = props;
  const { mountedThreadKeys } = useReconciledTerminalDrawerThreadKeys(
    activeThreadKey,
    props.activeTerminalOpen,
  );
  const mountedTerminalThreadRefs = mountedThreadKeys.flatMap((mountedThreadKey) => {
    const mountedThreadRef = parseScopedThreadKey(mountedThreadKey);
    return mountedThreadRef ? [{ key: mountedThreadKey, threadRef: mountedThreadRef }] : [];
  });

  return mountedTerminalThreadRefs.map(({ key: mountedThreadKey, threadRef: mountedThreadRef }) => {
    const isActive = mountedThreadKey === activeThreadKey;
    return (
      <PersistentThreadTerminalDrawer
        key={mountedThreadKey}
        threadRef={mountedThreadRef}
        threadId={mountedThreadRef.threadId}
        active={isActive}
        composerHeight={isActive ? props.composerHeight : 0}
        launchContext={isActive ? props.launchContext : null}
        splitShortcutLabel={isActive ? props.splitShortcutLabel : undefined}
        splitVerticalShortcutLabel={isActive ? props.splitVerticalShortcutLabel : undefined}
        newShortcutLabel={isActive ? props.newShortcutLabel : undefined}
        closeShortcutLabel={isActive ? props.closeShortcutLabel : undefined}
        keybindings={isActive ? props.keybindings : EMPTY_KEYBINDINGS}
        onAddTerminalContext={isActive ? props.onAddTerminalContext : NOOP_ADD_TERMINAL_CONTEXT}
      />
    );
  });
}

/**
 * Keeps terminal drawers mounted for recently open threads, so switching back
 * to one finds its sessions as they were. Every thread's terminal and draft
 * state feeds the reconcile, so it subscribes here instead of in ChatView.
 */
export function ChatTerminalDrawers(props: ChatTerminalDrawersProps) {
  const host = use(ChatTerminalDrawerHostContext);
  if (host !== null) {
    return <HostedChatTerminalDrawerSlot {...props} host={host} />;
  }
  return <InlineChatTerminalDrawers {...props} />;
}
