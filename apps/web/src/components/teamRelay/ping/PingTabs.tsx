import { filterPingFiles, isPingFilePreviewable } from "@t3tools/client-runtime/state/ping-files";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PingFileCategory,
  PingFileEntry,
  PingFilesListResult,
  PingLinkEntry,
  PingLinksListResult,
} from "@t3tools/contracts/pingFiles";
import type { TeamRelayAttachment, TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import { T, useGT, useMessages } from "gt-react";
import {
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  EyeIcon,
  FileAudioIcon,
  FileCodeIcon,
  FileIcon,
  FileImageIcon,
  FileTextIcon,
  FileVideoIcon,
  ForwardIcon,
  Link2Icon,
  MessageSquareIcon,
  PaperclipIcon,
  PinIcon,
  PinOffIcon,
} from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { cn } from "~/lib/utils";
import { useEnvironmentQuery } from "~/state/query";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Skeleton } from "../../ui/skeleton";
import { TeamRelayAvatar } from "../TeamRelayAvatar";
import { displayName } from "../teamRelayChat.logic";

export type PingConversationTab = "messages" | "files" | "pins" | "links";

/**
 * Refreshes conversation pins, files, links and bookmarks atoms from the conversation pane
 * whenever live relay events arrive, even while the user is viewing another tab.
 */
export function usePingConversationLiveRefresh({
  environmentId,
  groupId,
  enabled,
  live,
}: {
  readonly environmentId: EnvironmentId;
  readonly groupId: string | null;
  readonly enabled: boolean;
  readonly live: {
    readonly pingPinsVersion?: number;
    readonly pingAttachmentsVersion?: number;
    readonly pingLinksVersion?: number;
    readonly pingBookmarksVersion?: number;
  } | null;
}) {
  const pinsVersion = live?.pingPinsVersion ?? 0;
  const filesVersion = live?.pingAttachmentsVersion ?? 0;
  const linksVersion = live?.pingLinksVersion ?? 0;
  const bookmarksVersion = live?.pingBookmarksVersion ?? 0;
  const last = useRef({
    pins: pinsVersion,
    files: filesVersion,
    links: linksVersion,
    bookmarks: bookmarksVersion,
  });
  const refresh = useEffectEvent((kind: "pins" | "files" | "links" | "bookmarks") => {
    if (!enabled || groupId === null) return;
    if (kind === "pins") {
      appAtomRegistry.refresh(
        teamRelayEnvironment.pingPinsList({ environmentId, input: { groupId } }),
      );
    } else if (kind === "files") {
      appAtomRegistry.refresh(
        teamRelayEnvironment.pingFilesList({ environmentId, input: { groupId } }),
      );
      appAtomRegistry.refresh(teamRelayEnvironment.pingFilesList({ environmentId, input: {} }));
    } else if (kind === "links") {
      appAtomRegistry.refresh(
        teamRelayEnvironment.pingLinksList({ environmentId, input: { groupId } }),
      );
    } else {
      appAtomRegistry.refresh(
        teamRelayEnvironment.pingBookmarksList({ environmentId, input: { groupId } }),
      );
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Invalidates cached Ping tab atoms when matching live relay events arrive, even off-tab.
  useEffect(() => {
    if (pinsVersion !== last.current.pins) {
      last.current.pins = pinsVersion;
      refresh("pins");
    }
    if (filesVersion !== last.current.files) {
      last.current.files = filesVersion;
      refresh("files");
    }
    if (linksVersion !== last.current.links) {
      last.current.links = linksVersion;
      refresh("links");
    }
    if (bookmarksVersion !== last.current.bookmarks) {
      last.current.bookmarks = bookmarksVersion;
      refresh("bookmarks");
    }
  }, [pinsVersion, filesVersion, linksVersion, bookmarksVersion]);
}

export function PingConversationTabPanel({
  activeTab,
  environmentId,
  groupId,
  overview,
  canPin,
  onPreview,
  onDownload,
  onShare,
  onJump,
  onChanged,
}: {
  readonly activeTab: Exclude<PingConversationTab, "messages">;
  readonly environmentId: EnvironmentId;
  readonly groupId: string;
  readonly overview: TeamRelayChatOverview;
  readonly canPin: boolean;
  readonly onPreview: (attachment: TeamRelayAttachment, messageId: string) => void;
  readonly onDownload: (attachment: TeamRelayAttachment) => void;
  readonly onShare: (attachment: TeamRelayAttachment) => void;
  readonly onJump: (messageId: string) => void;
  readonly onChanged: () => void;
}) {
  if (activeTab === "files") {
    return (
      <PingConversationFilesTab
        environmentId={environmentId}
        groupId={groupId}
        overview={overview}
        onPreview={onPreview}
        onDownload={onDownload}
        onShare={(file) =>
          onShare({ sha256: file.sha256, name: file.name, mime: file.mime, size: file.size })
        }
        onJump={onJump}
      />
    );
  }
  if (activeTab === "pins") {
    return (
      <PingConversationPinsTab
        environmentId={environmentId}
        groupId={groupId}
        overview={overview}
        canPin={canPin}
        onDownload={onDownload}
        onJump={onJump}
        onChanged={onChanged}
      />
    );
  }
  return (
    <PingConversationLinksTab
      environmentId={environmentId}
      groupId={groupId}
      overview={overview}
      onJump={onJump}
    />
  );
}

const TAB_ORDER: ReadonlyArray<PingConversationTab> = ["messages", "files", "pins", "links"];

export function PingConversationTabs({
  active,
  onChange,
  pinCount,
}: {
  readonly active: PingConversationTab;
  readonly onChange: (tab: PingConversationTab) => void;
  readonly pinCount: number;
}) {
  const gt = useGT();
  const refs = useRef<Record<PingConversationTab, HTMLButtonElement | null>>({
    messages: null,
    files: null,
    pins: null,
    links: null,
  });

  const tabs: ReadonlyArray<{
    readonly id: PingConversationTab;
    readonly label: string;
    readonly icon: typeof MessageSquareIcon;
    readonly badge?: number;
  }> = [
    { id: "messages", label: gt`Messages`, icon: MessageSquareIcon },
    { id: "files", label: gt`Files`, icon: PaperclipIcon },
    { id: "pins", label: gt`Pins`, icon: PinIcon, ...(pinCount > 0 ? { badge: pinCount } : {}) },
    { id: "links", label: gt`Links`, icon: Link2Icon },
  ];

  const moveFocus = (next: PingConversationTab) => {
    onChange(next);
    refs.current[next]?.focus();
  };

  return (
    <div
      role="tablist"
      aria-label={gt`Conversation views`}
      data-ping-conversation-tabs=""
      className="flex items-center gap-1 border-b bg-background px-3 @md/messaging:px-5"
    >
      {tabs.map(({ id, label, icon: Icon, badge }) => {
        const selected = active === id;
        return (
          <button
            key={id}
            ref={(node) => {
              refs.current[id] = node;
            }}
            type="button"
            role="tab"
            id={`ping-tab-${id}`}
            aria-selected={selected}
            aria-controls={`ping-tabpanel-${id}`}
            tabIndex={selected ? 0 : -1}
            className={cn(
              "relative inline-flex h-9 items-center gap-1.5 px-2.5 text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
              selected
                ? "font-semibold text-foreground after:absolute after:inset-x-1 after:bottom-0 after:h-0.5 after:rounded-full after:bg-primary"
                : "text-messaging-muted hover:text-foreground",
            )}
            onClick={() => onChange(id)}
            onKeyDown={(event) => {
              const index = TAB_ORDER.indexOf(id);
              if (event.key === "ArrowRight") {
                event.preventDefault();
                moveFocus(TAB_ORDER[(index + 1) % TAB_ORDER.length]!);
              } else if (event.key === "ArrowLeft") {
                event.preventDefault();
                moveFocus(TAB_ORDER[(index - 1 + TAB_ORDER.length) % TAB_ORDER.length]!);
              } else if (event.key === "Home") {
                event.preventDefault();
                moveFocus(TAB_ORDER[0]!);
              } else if (event.key === "End") {
                event.preventDefault();
                moveFocus(TAB_ORDER.at(-1)!);
              }
            }}
          >
            <Icon aria-hidden className="size-3.5" />
            <span>{label}</span>
            {badge !== undefined ? (
              <span className="rounded-full bg-muted px-1.5 text-messaging-muted text-xs tabular-nums">
                {badge}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

export function categoryIcon(category: PingFileCategory) {
  switch (category) {
    case "image":
      return FileImageIcon;
    case "video":
      return FileVideoIcon;
    case "audio":
      return FileAudioIcon;
    case "code":
      return FileCodeIcon;
    case "pdf":
    case "text":
      return FileTextIcon;
    default:
      return FileIcon;
  }
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function PingConversationFilesTab({
  environmentId,
  groupId,
  overview,
  onPreview,
  onDownload,
  onShare,
  onJump,
}: {
  readonly environmentId: EnvironmentId;
  readonly groupId: string;
  readonly overview: TeamRelayChatOverview;
  readonly onPreview: (attachment: TeamRelayAttachment, messageId: string) => void;
  readonly onDownload: (attachment: TeamRelayAttachment) => void;
  readonly onShare: (file: PingFileEntry) => void;
  readonly onJump: (messageId: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const query = useEnvironmentQuery(
    teamRelayEnvironment.pingFilesList({ environmentId, input: { groupId } }),
    messages,
  );
  const fetchOlder = useAtomCommand(teamRelayEnvironment.pingFilesPage, {
    label: "Older Ping files",
    reportFailure: false,
  });
  // Snapshots page 1 when "Load older" starts so a live refresh of page 1 never drops files in the gap.
  const [olderPages, setOlderPages] = useState<ReadonlyArray<PingFilesListResult>>([]);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<PingFileCategory | "all">("all");

  const pages = query.data ? [query.data, ...olderPages] : olderPages;
  const deduped = new Map<string, PingFileEntry>();
  for (const page of pages) {
    for (const file of page.files) {
      const key = `${file.messageId}:${file.sha256}`;
      if (!deduped.has(key)) deduped.set(key, file);
    }
  }
  const countedPages = olderPages.length > 0 ? olderPages : query.data ? [query.data] : [];
  const totalScanned = countedPages.reduce((sum, page) => sum + (page.scannedMessages ?? 0), 0);
  const lastPage = pages.at(-1);
  const hasMore = lastPage?.hasMore === true;
  const nextBefore = lastPage?.nextBefore;
  const files = filterPingFiles(
    [...deduped.values()],
    { query: search, category },
    overview.people,
  );

  const loadOlder = async () => {
    if (!hasMore || nextBefore === undefined || loadingOlder) return;
    setLoadingOlder(true);
    setPageError(null);
    const result = await fetchOlder({
      environmentId,
      input: {
        groupId,
        before: nextBefore,
        ...(lastPage?.scannedCursor ? { scannedCursor: lastPage.scannedCursor } : {}),
      },
    });
    setLoadingOlder(false);
    if (result._tag === "Success") {
      setOlderPages((current) =>
        current.length === 0 && query.data
          ? [query.data, result.value]
          : [...current, result.value],
      );
      return;
    }
    setPageError(
      teamRelayFailure(squashAtomCommandFailure(result)) ?? gt`Could not load older files.`,
    );
  };

  const categories: ReadonlyArray<{
    readonly id: PingFileCategory | "all";
    readonly label: string;
  }> = [
    { id: "all", label: gt`All` },
    { id: "image", label: gt`Images` },
    { id: "pdf", label: gt`PDFs` },
    { id: "video", label: gt`Video` },
    { id: "audio", label: gt`Audio` },
    { id: "code", label: gt`Code` },
    { id: "text", label: gt`Text` },
  ];

  return (
    <div
      role="tabpanel"
      id="ping-tabpanel-files"
      aria-labelledby="ping-tab-files"
      className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 py-3 @md/messaging:px-5"
    >
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Input
          aria-label={gt`Search files in this conversation`}
          placeholder={gt`Search files by name…`}
          className="max-w-xs"
          value={search}
          onChange={(event) => setSearch(event.currentTarget.value)}
        />
        <div className="flex flex-wrap gap-1" role="group" aria-label={gt`Filter by file type`}>
          {categories.map((item) => (
            <Button
              key={item.id}
              size="xs"
              variant={category === item.id ? "default" : "outline"}
              onClick={() => setCategory(item.id)}
            >
              {item.label}
            </Button>
          ))}
        </div>
      </div>

      {query.isPending && query.data === null ? (
        <div className="grid gap-2">
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
        </div>
      ) : query.error && query.data === null ? (
        <div className="grid justify-items-start gap-2 rounded-lg border p-4" role="alert">
          <p className="text-destructive text-sm">
            {teamRelayFailure(query.failure) ?? query.error}
          </p>
          <Button size="xs" variant="outline" onClick={() => query.refresh()}>
            <T>Try again</T>
          </Button>
        </div>
      ) : files.length === 0 ? (
        <div className="grid justify-items-center gap-2 rounded-lg border p-6 text-center text-messaging-muted text-sm">
          <p>
            {hasMore
              ? search || category !== "all"
                ? gt`No matching files in the last ${{ count: totalScanned }} messages searched.`
                : gt`No files in the last ${{ count: totalScanned }} messages searched. Older messages haven't been searched yet.`
              : search || category !== "all"
                ? gt`No files match your filter.`
                : gt`No files have been shared in this conversation yet.`}
          </p>
          {hasMore && nextBefore !== undefined ? (
            <Button
              size="xs"
              variant="outline"
              disabled={loadingOlder}
              onClick={() => void loadOlder()}
            >
              {loadingOlder ? gt`Loading…` : gt`Load older`}
            </Button>
          ) : null}
          {pageError ? (
            <p className="text-destructive text-xs" role="alert">
              {pageError}
            </p>
          ) : null}
        </div>
      ) : (
        <>
          <ul className="grid gap-2">
            {files.map((file) => {
              const Icon = categoryIcon(file.category);
              const attachment: TeamRelayAttachment = {
                sha256: file.sha256,
                name: file.name,
                mime: file.mime,
                size: file.size,
              };
              return (
                <li
                  key={`${file.messageId}:${file.sha256}`}
                  className="flex flex-wrap items-center gap-3 rounded-lg border bg-messaging-elevated px-3 py-2.5"
                >
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-info/10 text-info-foreground">
                    <Icon aria-hidden className="size-5" />
                  </span>
                  <div className="grid min-w-0 flex-1 gap-0.5">
                    <span className="truncate font-semibold text-sm">{file.name}</span>
                    <span className="truncate text-messaging-muted text-xs">
                      {displayName(file.author, overview.people)} · {formatFileSize(file.size)} ·{" "}
                      {new Date(file.createdAt * 1000).toLocaleDateString()}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {isPingFilePreviewable(file.category) ? (
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => onPreview(attachment, file.messageId)}
                      >
                        <EyeIcon />
                        <T>Preview</T>
                      </Button>
                    ) : null}
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt`Download ${{ name: file.name }}`}
                      onClick={() => onDownload(attachment)}
                    >
                      <DownloadIcon />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt`Share ${{ name: file.name }}`}
                      onClick={() => onShare(file)}
                    >
                      <ForwardIcon />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt`Jump to message`}
                      onClick={() => onJump(file.messageId)}
                    >
                      <MessageSquareIcon />
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
          {hasMore ? (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/30 px-3 py-2 text-messaging-muted text-xs">
              <span>
                {gt`Searched the last ${{ count: totalScanned }} messages. Older messages haven't been searched yet.`}
              </span>
              {nextBefore !== undefined ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={loadingOlder}
                  onClick={() => void loadOlder()}
                >
                  {loadingOlder ? gt`Loading…` : gt`Load older`}
                </Button>
              ) : null}
            </div>
          ) : null}
          {pageError ? (
            <p className="mt-2 text-destructive text-xs" role="alert">
              {pageError}
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}

function PingConversationPinsTab({
  environmentId,
  groupId,
  overview,
  canPin,
  onDownload,
  onJump,
  onChanged,
}: {
  readonly environmentId: EnvironmentId;
  readonly groupId: string;
  readonly overview: TeamRelayChatOverview;
  readonly canPin: boolean;
  readonly onDownload?: ((attachment: TeamRelayAttachment) => void) | undefined;
  readonly onJump: (messageId: string) => void;
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const query = useEnvironmentQuery(
    teamRelayEnvironment.pingPinsList({ environmentId, input: { groupId } }),
    messages,
  );
  const setPin = useAtomCommand(teamRelayEnvironment.pingPinsSet, {
    label: "Ping pins",
    reportFailure: false,
  });
  const [unpinError, setUnpinError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const unpin = async (eventId: string) => {
    setBusyId(eventId);
    setUnpinError(null);
    const result = await setPin({ environmentId, input: { groupId, eventId, pinned: false } });
    setBusyId(null);
    if (result._tag === "Success") {
      onChanged();
      return;
    }
    setUnpinError(
      teamRelayFailure(squashAtomCommandFailure(result)) ?? gt`Could not unpin message.`,
    );
  };

  return (
    <div
      role="tabpanel"
      id="ping-tabpanel-pins"
      aria-labelledby="ping-tab-pins"
      className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 py-3 @md/messaging:px-5"
    >
      {unpinError ? (
        <p
          className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-destructive text-sm"
          role="alert"
        >
          {unpinError}
        </p>
      ) : null}
      {query.isPending && query.data === null ? (
        <div className="grid gap-2">
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-20 w-full" />
        </div>
      ) : query.error && query.data === null ? (
        <div className="grid justify-items-start gap-2 rounded-lg border p-4" role="alert">
          <p className="text-destructive text-sm">
            {teamRelayFailure(query.failure) ?? query.error}
          </p>
          <Button size="xs" variant="outline" onClick={() => query.refresh()}>
            <T>Try again</T>
          </Button>
        </div>
      ) : (query.data?.messages.length ?? 0) === 0 ? (
        <p className="rounded-lg border p-6 text-center text-messaging-muted text-sm">
          <T>No pinned messages yet. Choose Pin from a message menu to keep it here.</T>
        </p>
      ) : (
        <ul className="grid gap-2">
          {query.data!.messages.map((message) => (
            <li
              key={message.id}
              className="grid gap-2 rounded-lg border bg-messaging-elevated px-3 py-2.5"
            >
              <div className="flex items-center gap-2">
                <TeamRelayAvatar pubkey={message.author} people={overview.people} size={20} />
                <span className="font-semibold text-sm">
                  {displayName(message.author, overview.people)}
                </span>
                <time className="text-messaging-muted text-xs">
                  {new Date(message.createdAt * 1000).toLocaleString()}
                </time>
                <div className="ms-auto flex items-center gap-1">
                  <Button size="xs" variant="outline" onClick={() => onJump(message.id)}>
                    <MessageSquareIcon />
                    <T>Jump</T>
                  </Button>
                  {canPin ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busyId === message.id}
                      onClick={() => void unpin(message.id)}
                    >
                      <PinOffIcon />
                      <T>Unpin</T>
                    </Button>
                  ) : null}
                </div>
              </div>
              {message.content ? (
                <p className="line-clamp-4 whitespace-pre-wrap break-words text-sm">
                  {message.content}
                </p>
              ) : null}
              {message.attachments.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {message.attachments.map((attachment) => (
                    <Button
                      key={attachment.sha256}
                      size="xs"
                      variant="outline"
                      onClick={() => onDownload?.(attachment)}
                    >
                      <DownloadIcon />
                      <span className="max-w-48 truncate">{attachment.name}</span>
                    </Button>
                  ))}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function PingConversationLinksTab({
  environmentId,
  groupId,
  overview,
  onJump,
}: {
  readonly environmentId: EnvironmentId;
  readonly groupId: string;
  readonly overview: TeamRelayChatOverview;
  readonly onJump: (messageId: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { copyToClipboard } = useCopyToClipboard();
  const [search, setSearch] = useState("");
  const query = useEnvironmentQuery(
    teamRelayEnvironment.pingLinksList({ environmentId, input: { groupId } }),
    messages,
  );
  const fetchOlder = useAtomCommand(teamRelayEnvironment.pingLinksPage, {
    label: "Older Ping links",
    reportFailure: false,
  });
  const [olderPages, setOlderPages] = useState<ReadonlyArray<PingLinksListResult>>([]);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);

  const pages = query.data ? [query.data, ...olderPages] : olderPages;
  const deduped = new Map<string, PingLinkEntry>();
  for (const page of pages) {
    for (const link of page.links) {
      const key = `${link.messageId}:${link.url}`;
      if (!deduped.has(key)) deduped.set(key, link);
    }
  }
  const countedPages = olderPages.length > 0 ? olderPages : query.data ? [query.data] : [];
  const totalScanned = countedPages.reduce((sum, page) => sum + (page.scannedMessages ?? 0), 0);
  const lastPage = pages.at(-1);
  const hasMore = lastPage?.hasMore === true;
  const nextBefore = lastPage?.nextBefore;
  const needle = search.trim().toLowerCase();
  const links = [...deduped.values()].filter(
    (link) =>
      needle === "" ||
      link.url.toLowerCase().includes(needle) ||
      link.host.toLowerCase().includes(needle) ||
      (link.label?.toLowerCase().includes(needle) ?? false) ||
      link.excerpt.toLowerCase().includes(needle),
  );

  const loadOlder = async () => {
    if (!hasMore || nextBefore === undefined || loadingOlder) return;
    setLoadingOlder(true);
    setPageError(null);
    const result = await fetchOlder({
      environmentId,
      input: {
        groupId,
        before: nextBefore,
        ...(lastPage?.scannedCursor ? { scannedCursor: lastPage.scannedCursor } : {}),
      },
    });
    setLoadingOlder(false);
    if (result._tag === "Success") {
      setOlderPages((current) =>
        current.length === 0 && query.data
          ? [query.data, result.value]
          : [...current, result.value],
      );
      return;
    }
    setPageError(
      teamRelayFailure(squashAtomCommandFailure(result)) ?? gt`Could not load older links.`,
    );
  };

  return (
    <div
      role="tabpanel"
      id="ping-tabpanel-links"
      aria-labelledby="ping-tab-links"
      className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 py-3 @md/messaging:px-5"
    >
      <div className="mb-3">
        <Input
          aria-label={gt`Search links in this conversation`}
          placeholder={gt`Search links…`}
          className="max-w-xs"
          value={search}
          onChange={(event) => setSearch(event.currentTarget.value)}
        />
      </div>

      {query.isPending && query.data === null ? (
        <div className="grid gap-2">
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-16 w-full" />
        </div>
      ) : query.error && query.data === null ? (
        <div className="grid justify-items-start gap-2 rounded-lg border p-4" role="alert">
          <p className="text-destructive text-sm">
            {teamRelayFailure(query.failure) ?? query.error}
          </p>
          <Button size="xs" variant="outline" onClick={() => query.refresh()}>
            <T>Try again</T>
          </Button>
        </div>
      ) : links.length === 0 ? (
        <div className="grid justify-items-center gap-2 rounded-lg border p-6 text-center text-messaging-muted text-sm">
          <p>
            {hasMore
              ? needle
                ? gt`No matching links in the last ${{ count: totalScanned }} messages searched.`
                : gt`No links in the last ${{ count: totalScanned }} messages searched. Older messages haven't been searched yet.`
              : needle
                ? gt`No links match your search.`
                : gt`No links have been shared in this conversation yet.`}
          </p>
          {hasMore && nextBefore !== undefined ? (
            <Button
              size="xs"
              variant="outline"
              disabled={loadingOlder}
              onClick={() => void loadOlder()}
            >
              {loadingOlder ? gt`Loading…` : gt`Load older`}
            </Button>
          ) : null}
          {pageError ? (
            <p className="text-destructive text-xs" role="alert">
              {pageError}
            </p>
          ) : null}
        </div>
      ) : (
        <>
          <ul className="grid gap-2">
            {links.map((link) => (
              <li
                key={`${link.messageId}:${link.url}`}
                className="flex flex-wrap items-start gap-3 rounded-lg border bg-messaging-elevated px-3 py-2.5"
              >
                <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md bg-info/10 text-info-foreground">
                  <Link2Icon aria-hidden className="size-4" />
                </span>
                <div className="grid min-w-0 flex-1 gap-0.5">
                  <a
                    href={link.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex min-w-0 items-center gap-1 font-semibold text-sm hover:underline"
                  >
                    <span className="truncate">{link.label ?? link.url}</span>
                    <ExternalLinkIcon
                      aria-hidden
                      className="size-3 shrink-0 text-messaging-muted"
                    />
                  </a>
                  <span className="truncate text-messaging-muted text-xs">
                    {link.host} · {displayName(link.author, overview.people)} ·{" "}
                    {new Date(link.createdAt * 1000).toLocaleDateString()}
                  </span>
                  {link.excerpt ? (
                    <p className="line-clamp-2 text-messaging-muted text-xs">{link.excerpt}</p>
                  ) : null}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt`Copy link`}
                    onClick={() => copyToClipboard(link.url, undefined)}
                  >
                    <CopyIcon />
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt`Jump to message`}
                    onClick={() => onJump(link.messageId)}
                  >
                    <MessageSquareIcon />
                  </Button>
                </div>
              </li>
            ))}
          </ul>
          {hasMore ? (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/30 px-3 py-2 text-messaging-muted text-xs">
              <span>
                {gt`Searched the last ${{ count: totalScanned }} messages. Older messages haven't been searched yet.`}
              </span>
              {nextBefore !== undefined ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={loadingOlder}
                  onClick={() => void loadOlder()}
                >
                  {loadingOlder ? gt`Loading…` : gt`Load older`}
                </Button>
              ) : null}
            </div>
          ) : null}
          {pageError ? (
            <p className="mt-2 text-destructive text-xs" role="alert">
              {pageError}
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}
