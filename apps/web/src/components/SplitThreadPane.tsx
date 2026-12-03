import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  parseThreadKey,
  threadKey as entityThreadKey,
} from "@t3tools/client-runtime/state/entities";
import { visibilityParentKey } from "@t3tools/client-runtime/state/threads";
import type { ScopedThreadRef } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { T, useGT } from "gt-react";
import { XIcon } from "lucide-react";

import ChatView, { type ChatViewSplitPaneConfig } from "./ChatView";
import { BackgroundThreadContext, HiddenThreadContext } from "./chat/backgroundThread";
import { useOpenThreadFamily } from "./ThreadRouteView";
import { Button } from "./ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "./ui/empty";
import { ComposerHandleContext } from "../composerHandleContext";
import { useAnyEnvironmentHiding, useQuietThreadShell } from "../state/entities";
import { environmentUnreachableAtom } from "../state/presentation";
import { useEnvironmentShellStatus } from "../state/shell";
import { environmentThreadShells, useEnvironmentThread } from "../state/threads";
import { isThreadRouteSnapshotAuthoritative, resolveThreadRouteRenderState } from "../threadRoutes";

export function SplitThreadPane({
  threadRef,
  background,
  focused,
  isLast,
  onFocus,
  onClose,
  onMakePrimary,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly background: boolean;
  readonly focused: boolean;
  readonly isLast: boolean;
  readonly onFocus: () => void;
  readonly onClose: () => void;
  readonly onMakePrimary: () => void;
}) {
  const gt = useGT();
  const threadKey = scopedThreadKey(threadRef);
  const serverThreadShell = useQuietThreadShell(threadRef);
  const shellStatus = useEnvironmentShellStatus(threadRef.environmentId);
  const environmentUnreachable = useAtomValue(environmentUnreachableAtom(threadRef.environmentId));
  const bootstrapComplete = isThreadRouteSnapshotAuthoritative(shellStatus);
  const unlistedThreadRef = serverThreadShell === null ? threadRef : null;
  const unlistedThreadDetail = useEnvironmentThread(
    unlistedThreadRef?.environmentId ?? null,
    unlistedThreadRef?.threadId ?? null,
  );
  useOpenThreadFamily(threadRef, bootstrapComplete && unlistedThreadRef !== null);
  const hiddenKeys = useAtomValue(environmentThreadShells.hiddenThreadKeysAtom);
  const unlistedThread = Option.getOrNull(Option.map(unlistedThreadDetail.data, (p) => p.thread));
  const unlistedParentKey =
    unlistedThreadRef === null || unlistedThread === null
      ? null
      : visibilityParentKey(unlistedThreadRef.environmentId, unlistedThread);
  const unlistedParentShell = useQuietThreadShell(
    unlistedParentKey === null ? null : parseThreadKey(unlistedParentKey),
  );
  const hidingAnywhere = useAnyEnvironmentHiding();
  const hiddenByTagFilter = hiddenKeys.has(entityThreadKey(threadRef));
  // Cached detail can predate a tag or an archive, so while hiding an off-shell thread opens only
  // as the child of a loaded, visible parent (lineage never changes); anything else stays closed.
  const offShellBlocked =
    hidingAnywhere &&
    unlistedThreadRef !== null &&
    !(
      unlistedParentKey !== null &&
      unlistedParentShell !== null &&
      !hiddenKeys.has(unlistedParentKey)
    );

  const renderState = resolveThreadRouteRenderState({
    bootstrapComplete,
    serverThreadExists: serverThreadShell !== null,
    serverThreadDeleted: serverThreadShell?.deletedAt != null,
    unlistedThreadDetail,
    draftThreadExists: false,
    environmentUnreachable,
  });

  const splitPaneConfig: ChatViewSplitPaneConfig = {
    role: "secondary",
    focused,
    isFirst: false,
    isLast,
    onFocus,
    onClose,
    onMakePrimary,
  };

  const blockedByVisibility =
    hiddenByTagFilter || (offShellBlocked && bootstrapComplete && unlistedThread !== null);

  let body: React.ReactNode = null;
  if (renderState === "unreachable" || renderState === "missing" || blockedByVisibility) {
    body = (
      <div className="flex min-h-0 flex-1 flex-col bg-background">
        <div className="flex h-[var(--workspace-topbar-height)] shrink-0 items-center justify-end border-b border-border px-3">
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={gt`Close split pane`}
            onClick={onClose}
          >
            <XIcon />
          </Button>
        </div>
        <Empty className="flex-1">
          <EmptyHeader>
            <EmptyTitle>
              {renderState === "unreachable" ? (
                <T>Thread unavailable</T>
              ) : (
                <T>Thread no longer available</T>
              )}
            </EmptyTitle>
            <EmptyDescription>
              {renderState === "unreachable" ? (
                <T>This thread is on an environment this app is not connected to.</T>
              ) : (
                <T>This thread was archived or deleted.</T>
              )}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button size="sm" onClick={onClose}>
              <T>Close pane</T>
            </Button>
          </EmptyContent>
        </Empty>
      </div>
    );
  } else if (
    !offShellBlocked &&
    (renderState === "ready" || (renderState === "loading" && serverThreadShell !== null))
  ) {
    body = (
      <BackgroundThreadContext value={background || !focused}>
        <HiddenThreadContext value={background}>
          <ComposerHandleContext value={null}>
            <ChatView
              key={threadKey}
              environmentId={threadRef.environmentId}
              threadId={threadRef.threadId}
              routeKind="server"
              reserveTitleBarControlInset={isLast}
              splitPane={splitPaneConfig}
            />
          </ComposerHandleContext>
        </HiddenThreadContext>
      </BackgroundThreadContext>
    );
  }

  return (
    <div
      data-split-pane={threadKey}
      data-split-pane-role="secondary"
      data-split-pane-focused={focused ? "true" : "false"}
      className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      onPointerDownCapture={onFocus}
      onFocusCapture={onFocus}
    >
      <div
        aria-hidden
        className={
          focused
            ? "pointer-events-none absolute inset-x-0 top-0 z-30 h-0.5 bg-primary"
            : "pointer-events-none absolute inset-x-0 top-0 z-30 h-0.5 bg-transparent"
        }
      />
      {body}
    </div>
  );
}
