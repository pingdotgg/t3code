import type { ResolvedKeybindingsConfig } from "@t3tools/contracts";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  createContext,
  memo,
  use,
  useInsertionEffect,
  useLayoutEffect,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { HiddenThreadContext } from "./backgroundThread";
import { useShallow } from "zustand/react/shallow";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useOwnerWindow } from "../../lib/ownerWindow";
import type { TerminalContextSelection } from "../../lib/terminalContext";
import { usePanelAnimationSettings, usePanelPresence } from "../../panelAnimations";
import { useThreadRefs } from "../../state/entities";
import { useTerminalUiStateStore } from "../../terminalUiStateStore";
import { useThreadPopoutStore } from "../../threadPopoutStore";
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
  readonly onTerminalOpenChange: (open: boolean) => void;
  readonly toggleShortcutLabel: string | undefined;
  readonly splitShortcutLabel: string | undefined;
  readonly splitVerticalShortcutLabel: string | undefined;
  readonly newShortcutLabel: string | undefined;
  readonly closeShortcutLabel: string | undefined;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly onAddTerminalContext: (selection: TerminalContextSelection) => void;
}

// Each terminal has one stable portal. Its chat can leave the deck and
// return without recreating the terminal view.
const DrawerContext = createContext<{
  show: (props: ChatTerminalDrawersProps) => void;
  hosts: Map<string, HTMLElement>;
  containers: Map<string, HTMLElement>;
} | null>(null);

export function TerminalDrawerHost({ children }: { children: ReactNode }) {
  const [props, show] = useState<ChatTerminalDrawersProps | null>(null);
  const [host] = useState(() => ({
    hosts: new Map<string, HTMLElement>(),
    containers: new Map<string, HTMLElement>(),
    show,
  }));
  return (
    <DrawerContext value={host}>
      {children}
      {props && <Drawers {...props} />}
    </DrawerContext>
  );
}

export const ChatTerminalDrawers = memo(function ChatTerminalDrawers(
  props: ChatTerminalDrawersProps,
) {
  const host = use(DrawerContext);
  const key = props.activeThreadKey;
  const hidden = use(HiddenThreadContext);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the shared drawer uses the shown chat's callbacks and dimensions
  useLayoutEffect(() => {
    if (host && !hidden) host.show(props);
  }, [host, hidden, props]);
  if (!host) return <Drawers {...props} />;
  if (!key) return null;
  return (
    <div
      key={key}
      className="contents"
      ref={(node) => {
        if (!node) return;
        host.hosts.set(key, node);
        const container = host.containers.get(key);
        if (container && container.parentElement !== node) node.append(container);
        return () => {
          host.hosts.delete(key);
        };
      }}
    />
  );
});

function TerminalPortal({ threadKey, children }: { threadKey: string; children: ReactNode }) {
  const host = use(DrawerContext);
  const [container] = useState(() => {
    const node = document.createElement("div");
    node.className = "contents";
    return node;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attach the portal before a cached drawer measures its chat column in a child layout effect
  useInsertionEffect(() => {
    if (!host) return;
    host.containers.set(threadKey, container);
    const node = host.hosts.get(threadKey);
    if (node && container.parentElement !== node) node.append(container);
    return () => {
      host.containers.delete(threadKey);
      container.remove();
    };
  }, [host, threadKey, container]);
  return host ? createPortal(children, container) : children;
}

/**
 * Keeps terminal drawers mounted for recently open threads, so switching back to one finds its
 * sessions as they were. A terminal has one view: a thread in its own window is mounted there
 * only, so the main window drops its drawer and a pop-out keeps no drawer but its own.
 */
function Drawers(props: ChatTerminalDrawersProps) {
  const { activeThreadKey } = props;
  const openTerminalThreadKeys = useTerminalUiStateStore(
    useShallow((state) =>
      Object.entries(state.terminalUiStateByThreadKey).flatMap(
        ([nextThreadKey, nextTerminalUiState]) =>
          nextTerminalUiState.terminalOpen ? [nextThreadKey] : [],
      ),
    ),
  );
  const serverThreadRefs = useThreadRefs();
  const serverThreadKeys = serverThreadRefs.map(scopedThreadKey);
  const draftThreadsByThreadKey = useComposerDraftStore((store) => store.draftThreadsByThreadKey);
  const draftThreadKeys = Object.values(draftThreadsByThreadKey).map((draftThread) =>
    scopedThreadKey(scopeThreadRef(draftThread.environmentId, draftThread.threadId)),
  );
  const { active: panelAnimationsActive, durationMs: panelAnimationDurationMs } =
    usePanelAnimationSettings();
  const activeTerminalDrawerPresence = usePanelPresence(
    Boolean(activeThreadKey && props.activeTerminalOpen),
    true,
    panelAnimationsActive,
    activeThreadKey,
    panelAnimationDurationMs,
  );
  const [mountedTerminalThreadKeys, setMountedTerminalThreadKeys] = useState<string[]>([]);
  const inMainWindow = useOwnerWindow() === window;
  const poppedOutThreadKeys = useThreadPopoutStore(
    useShallow((state) => state.popouts.map((popout) => popout.key)),
  );
  const existingOpenTerminalThreadKeys = (() => {
    if (!inMainWindow) return [];
    const existingThreadKeys = new Set<string>([...serverThreadKeys, ...draftThreadKeys]);
    return openTerminalThreadKeys.filter(
      (nextThreadKey) =>
        existingThreadKeys.has(nextThreadKey) && !poppedOutThreadKeys.includes(nextThreadKey),
    );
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
  const mountedTerminalThreadRefs = mountedTerminalThreadKeys.flatMap((mountedThreadKey) => {
    const mountedThreadRef = parseScopedThreadKey(mountedThreadKey);
    return mountedThreadRef ? [{ key: mountedThreadKey, threadRef: mountedThreadRef }] : [];
  });

  return mountedTerminalThreadRefs.map(({ key: mountedThreadKey, threadRef: mountedThreadRef }) => (
    <TerminalPortal key={mountedThreadKey} threadKey={mountedThreadKey}>
      <PersistentThreadTerminalDrawer
        threadRef={mountedThreadRef}
        threadId={mountedThreadRef.threadId}
        active={mountedThreadKey === activeThreadKey}
        composerHeight={mountedThreadKey === activeThreadKey ? props.composerHeight : 0}
        launchContext={mountedThreadKey === activeThreadKey ? props.launchContext : null}
        onTerminalOpenChange={props.onTerminalOpenChange}
        toggleShortcutLabel={props.toggleShortcutLabel}
        splitShortcutLabel={props.splitShortcutLabel}
        splitVerticalShortcutLabel={props.splitVerticalShortcutLabel}
        newShortcutLabel={props.newShortcutLabel}
        closeShortcutLabel={props.closeShortcutLabel}
        keybindings={props.keybindings}
        onAddTerminalContext={props.onAddTerminalContext}
      />
    </TerminalPortal>
  ));
}
