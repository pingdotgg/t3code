import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { sortThreadArtifacts, threadArtifactHref } from "@t3tools/client-runtime/thread-artifacts";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadArtifact } from "@t3tools/contracts/threadArtifact";
import { msg, T, useGT, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  FileTextIcon,
  Globe2Icon,
  LinkIcon,
  MoreHorizontalIcon,
  Trash2Icon,
} from "lucide-react";
import { type MouseEvent, useState } from "react";

import { recordVisitForThread } from "~/browserHistoryStore";
import { canOpenLinksInApp } from "~/browser/browserLinkTarget";
import { openUrlInPreview } from "~/browser/openFileInPreview";
import { useOpenInSystemBrowser } from "~/browser/useOpenInSystemBrowser";
import { useOpenLink } from "~/browser/useOpenLink";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { previewEnvironment } from "~/state/preview";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";

import { readableFailure } from "../pullRequest/pullRequestDetail.logic";
import { RelativeTime } from "../RelativeTime";
import { Button } from "../ui/button";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";

function ArtifactRow({
  artifact,
  threadRef,
  focusDefault,
}: {
  artifact: ThreadArtifact;
  threadRef: ScopedThreadRef;
  focusDefault: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const openLink = useOpenLink(threadRef);
  const openInSystemBrowser = useOpenInSystemBrowser(threadRef.environmentId);
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const removeArtifact = useAtomCommand(threadEnvironment.removeArtifact, { reportFailure: false });
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPosition, setMenuPosition] = useState<{ x: number; y: number } | null>(null);
  const menuAnchor = menuPosition
    ? { getBoundingClientRect: () => new DOMRect(menuPosition.x, menuPosition.y, 0, 0) }
    : undefined;
  const href = threadArtifactHref(artifact.url);

  const reportOpenFailure = (failure: unknown) => {
    toastManager.add({
      type: "error",
      title: m(msg("Unable to open link in browser")),
      description: readableFailure(failure, m(msg("An error occurred."))),
    });
  };
  const openFromRow = (event: MouseEvent) => {
    if (href === null) return;
    event.preventDefault();
    void openLink(href, { event }).catch(reportOpenFailure);
  };
  const openInApp = async (url: string) => {
    const result = await openUrlInPreview({ threadRef, url, openPreview });
    if (result._tag === "Success") recordVisitForThread(threadRef, url);
    else if (!isAtomCommandInterrupted(result)) reportOpenFailure(squashAtomCommandFailure(result));
  };
  const remove = async () => {
    const result = await removeArtifact({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, artifactId: artifact.artifactId },
    });
    if (result._tag === "Success") return;
    toastManager.add({
      type: "error",
      title: m(msg("Could not remove the artifact")),
      description: readableFailure(
        squashAtomCommandFailure(result),
        m(msg("The server refused it.")),
      ),
    });
  };

  return (
    <li
      className="group flex min-w-0 items-center gap-1 rounded-md pr-1 hover:bg-accent/60"
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        setMenuPosition({ x: event.clientX, y: event.clientY });
        setMenuOpen(true);
      }}
    >
      <a
        href={href ?? undefined}
        target="_blank"
        rel="noopener noreferrer"
        onClick={openFromRow}
        data-workspace-focus-default={focusDefault ? "" : undefined}
        className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-2 text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <FileTextIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate" dir={textDirection(artifact.title)}>
          {artifact.title}
        </span>
        <span className="shrink-0 text-xs text-muted-foreground">
          <RelativeTime timestamp={artifact.updatedAt} />
        </span>
      </a>
      <Menu
        open={menuOpen}
        onOpenChange={(open) => {
          setMenuOpen(open);
          if (!open) setMenuPosition(null);
        }}
      >
        <span className="flex shrink-0 opacity-0 group-hover:opacity-100 has-[:focus-visible]:opacity-100 has-[[data-popup-open]]:opacity-100 pointer-coarse:opacity-100">
          <MenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon-micro"
                aria-label={gt`Actions for ${{ title: artifact.title }}`}
              >
                <MoreHorizontalIcon className="size-3.5" />
              </Button>
            }
          />
        </span>
        <MenuPopup
          anchor={menuAnchor}
          align={menuPosition ? "start" : "end"}
          side="bottom"
          sideOffset={menuPosition ? 0 : 4}
        >
          {href !== null && canOpenLinksInApp(threadRef) ? (
            <MenuItem onClick={() => void openInApp(href)}>
              <Globe2Icon className="size-3.5" />
              {m(msg("Open in integrated browser"))}
            </MenuItem>
          ) : null}
          {href !== null ? (
            <MenuItem onClick={() => void openInSystemBrowser(href).catch(reportOpenFailure)}>
              <ArrowUpRightIcon className="size-3.5" />
              {m(msg("Open in system browser"))}
            </MenuItem>
          ) : null}
          <MenuItem
            onClick={() =>
              void writeTextToClipboard(artifact.url, {
                target: "link",
                unavailableMessage: msg("Clipboard API is unavailable while copying link."),
                failureMessage: msg("Failed to copy link to the clipboard."),
              }).catch(() => {
                toastManager.add({ type: "error", title: m(msg("Could not copy the link")) });
              })
            }
          >
            <LinkIcon className="size-3.5" />
            <T>Copy link</T>
          </MenuItem>
          {canOperate ? (
            <MenuItem onClick={() => void remove()}>
              <Trash2Icon className="size-3.5" />
              <T>Remove from list</T>
            </MenuItem>
          ) : null}
        </MenuPopup>
      </Menu>
    </li>
  );
}

export function ThreadArtifactsPanel({
  threadRef,
  artifacts,
}: {
  threadRef: ScopedThreadRef;
  artifacts: ReadonlyArray<ThreadArtifact>;
}) {
  const m = useMessages();
  if (artifacts.length === 0) {
    return (
      <Empty size="compact">
        <EmptyMedia variant="icon">
          <FileTextIcon />
        </EmptyMedia>
        <EmptyHeader>
          <EmptyTitle>{m(msg("No artifacts in this thread yet."))}</EmptyTitle>
        </EmptyHeader>
      </Empty>
    );
  }
  return (
    <ul className="flex min-h-0 flex-1 flex-col overflow-y-auto p-2">
      {sortThreadArtifacts(artifacts).map((artifact, index) => (
        <ArtifactRow
          key={artifact.url}
          artifact={artifact}
          threadRef={threadRef}
          focusDefault={index === 0}
        />
      ))}
    </ul>
  );
}
