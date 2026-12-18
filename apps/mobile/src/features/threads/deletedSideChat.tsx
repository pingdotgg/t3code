import { useAtomValue } from "@effect/atom-react";
import { StackActions, useIsFocused, useNavigation } from "@react-navigation/native";
import type { EnvironmentThreadStatus } from "@t3tools/client-runtime/state/threads";
import { Atom } from "effect/reactivity";
import { type ReactNode, useEffect, useEffectEvent, useRef } from "react";
import {
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/AdaptiveWorkspaceLayout";
import type { ThreadInspectorTarget } from "./thread-inspector-navigation";
import {
  type DeletedSideChatOutcome,
  shouldClearPreviewedSideChat,
} from "./thread-route-hydration";

const EMPTY_PREVIEW_STATUS_ATOM = Atom.make<EnvironmentThreadStatus>("empty");

export function DeletedSideChatExit(props: {
  readonly action: Exclude<DeletedSideChatOutcome, { readonly kind: "none" | "hide-docked" }>;
  readonly onDismiss?: () => void;
  readonly emptyView?: ReactNode;
  readonly loadingView?: ReactNode;
}) {
  const navigation = useNavigation();
  const isFocused = useIsFocused();
  const exitedRef = useRef(false);
  const leave = useEffectEvent(() => {
    if (exitedRef.current || !navigation.isFocused()) return;
    exitedRef.current = true;
    if (props.action.kind === "dismiss") {
      props.onDismiss?.();
      return;
    }
    if (props.action.kind === "pop") {
      navigation.goBack();
      return;
    }
    navigation.dispatch(
      StackActions.replace("Thread", {
        environmentId: String(props.action.parent.environmentId),
        threadId: String(props.action.parent.threadId),
      }),
    );
  });
  // Wait until this route is focused so dismissing or replacing acts on this route, not a screen above it.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- leaves this deleted side chat route once it is focused
  useEffect(() => {
    if (isFocused) leave();
  }, [isFocused]);
  return props.action.kind === "dismiss" ? (props.emptyView ?? null) : (props.loadingView ?? null);
}

export function DeletedSideChatPreviewObserver(props: {
  readonly previewKey: string;
  readonly previewTargetType: ThreadInspectorTarget["type"] | null;
  readonly previewedSideChat: boolean;
  readonly hadSideChatShell: boolean;
  readonly previewedShellPresent: boolean;
  readonly removedByShell: boolean;
  readonly parentShellPresent: boolean;
  readonly previewDetailStatusAtom: Atom.Atom<EnvironmentThreadStatus>;
  readonly onClear: () => void;
}) {
  const { toggleAuxiliaryPane } = useAdaptiveWorkspaceLayout();
  const { panes } = useWorkspacePaneState();
  const navigation = useNavigation();
  const isFocused = useIsFocused();
  const previewedDetailStatus = useAtomValue(
    (props.previewedSideChat || props.hadSideChatShell) &&
      (panes.auxiliaryPaneVisible || !isFocused)
      ? props.previewDetailStatusAtom
      : EMPTY_PREVIEW_STATUS_ATOM,
  );
  const shouldClear = shouldClearPreviewedSideChat({
    previewTargetType: props.previewTargetType,
    previewedSideChat: props.previewedSideChat,
    hadSideChatShell: props.hadSideChatShell,
    previewedShellPresent: props.previewedShellPresent,
    previewedDetailStatus,
    removedByShell: props.removedByShell,
    parentShellPresent: props.parentShellPresent,
  });
  const clearedKeyRef = useRef<string | null>(null);
  const clearPreview = useEffectEvent((targetKey: string) => {
    if (clearedKeyRef.current === targetKey) return;
    clearedKeyRef.current = targetKey;
    props.onClear();
    if (isFocused && navigation.isFocused() && panes.auxiliaryPaneVisible) {
      toggleAuxiliaryPane();
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the parent route's inspector pointer and closes the inspector pane once the previewed side chat is deleted
  useEffect(() => {
    if (shouldClear) clearPreview(props.previewKey);
  }, [shouldClear, props.previewKey]);
  return null;
}
