import { groupPingBookmarks, parseSafeHttpUrl } from "@t3tools/client-runtime/state/ping-files";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PingBookmark,
  PingBookmarkAction,
  PingBookmarkFolder,
} from "@t3tools/contracts/pingFiles";
import { T, useGT, useMessages } from "gt-react";
import {
  ChevronDownIcon,
  ExternalLinkIcon,
  FolderIcon,
  FolderPlusIcon,
  Link2Icon,
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";

import { useEnvironmentQuery } from "~/state/query";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Input } from "../../ui/input";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../../ui/menu";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { toastManager } from "../../ui/toast";

type EditorModal =
  | { readonly _tag: "bookmark"; readonly existing?: PingBookmark; readonly folderId?: string }
  | { readonly _tag: "folder"; readonly existing?: PingBookmarkFolder };

/**
 * Channel bookmarks bar in the conversation header: links with a title and optional emoji,
 * grouped into optional folders. Lives in the channel for everyone.
 */
export function PingBookmarksBar({
  environmentId,
  groupId,
  canEdit,
}: {
  readonly environmentId: EnvironmentId;
  readonly groupId: string;
  readonly canEdit: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const query = useEnvironmentQuery(
    teamRelayEnvironment.pingBookmarksList({ environmentId, input: { groupId } }),
    messages,
  );
  const runAction = useAtomCommand(teamRelayEnvironment.pingBookmarkAction, {
    label: "Ping bookmarks",
    reportFailure: false,
  });
  const [modal, setModal] = useState<EditorModal | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const bookmarks = query.data?.bookmarks ?? [];
  const folders = query.data?.folders ?? [];
  const grouped = groupPingBookmarks(bookmarks, folders);
  const hasAny = bookmarks.length > 0 || folders.length > 0;

  if (query.error && query.data === null) {
    return (
      <div
        aria-label={gt`Channel bookmarks`}
        className="flex flex-wrap items-center gap-2 border-b bg-background px-3 py-1.5 text-xs @md/messaging:px-5"
        role="alert"
        data-ping-bookmarks-bar=""
      >
        <span className="text-destructive">{teamRelayFailure(query.failure) ?? query.error}</span>
        <Button size="xs" variant="outline" onClick={() => query.refresh()}>
          <T>Try again</T>
        </Button>
      </div>
    );
  }

  if (!hasAny && !canEdit) return null;

  const submit = async (action: PingBookmarkAction): Promise<boolean> => {
    setBusy(true);
    setActionError(null);
    const result = await runAction({ environmentId, input: action });
    setBusy(false);
    if (result._tag === "Success") return true;
    const reason =
      teamRelayFailure(squashAtomCommandFailure(result)) ?? gt`Could not save bookmark.`;
    setActionError(reason);
    toastManager.add({ type: "error", title: reason });
    return false;
  };

  return (
    <div
      aria-label={gt`Channel bookmarks`}
      className="flex flex-wrap items-center gap-1.5 border-b bg-background px-3 py-1.5 text-xs @md/messaging:px-5"
      data-ping-bookmarks-bar=""
    >
      {grouped.ungrouped.map((bookmark) => (
        <BookmarkChip
          key={bookmark.id}
          bookmark={bookmark}
          canEdit={canEdit}
          busy={busy}
          onEdit={() => {
            setActionError(null);
            setModal({ _tag: "bookmark", existing: bookmark });
          }}
          onRemove={() => void submit({ _tag: "removeBookmark", groupId, id: bookmark.id })}
        />
      ))}
      {grouped.folders.map(({ folder, bookmarks: items }) => (
        <Menu key={folder.id}>
          <MenuTrigger render={<Button size="xs" variant="outline" className="max-w-52" />}>
            {folder.emoji ? (
              <span aria-hidden>{folder.emoji}</span>
            ) : (
              <FolderIcon aria-hidden className="size-3.5 text-messaging-muted" />
            )}
            <span className="truncate">{folder.name}</span>
            <span className="text-messaging-muted tabular-nums">{items.length}</span>
            <ChevronDownIcon aria-hidden className="size-3 text-messaging-muted" />
          </MenuTrigger>
          <MenuPopup align="start" className="w-64">
            {items.length === 0 ? (
              <p className="px-2 py-1.5 text-messaging-muted text-xs">
                <T>No bookmarks in this folder yet.</T>
              </p>
            ) : (
              items.map((bookmark) => (
                <div key={bookmark.id} className="flex items-center gap-1 pr-1">
                  <a
                    href={bookmark.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex min-w-0 flex-1 items-center gap-2 rounded-sm px-2 py-1.5 text-sm hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    {bookmark.emoji ? (
                      <span aria-hidden className="shrink-0">
                        {bookmark.emoji}
                      </span>
                    ) : (
                      <Link2Icon aria-hidden className="size-3.5 shrink-0 text-messaging-muted" />
                    )}
                    <span className="truncate">{bookmark.title}</span>
                    <ExternalLinkIcon
                      aria-hidden
                      className="ms-auto size-3 shrink-0 text-messaging-muted"
                    />
                  </a>
                  {canEdit ? (
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      disabled={busy}
                      aria-label={gt`Edit ${{ title: bookmark.title }}`}
                      onClick={() => {
                        setActionError(null);
                        setModal({ _tag: "bookmark", existing: bookmark });
                      }}
                    >
                      <PencilIcon className="size-3" />
                    </Button>
                  ) : null}
                  {canEdit ? (
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      disabled={busy}
                      aria-label={gt`Remove ${{ title: bookmark.title }}`}
                      onClick={() =>
                        void submit({ _tag: "removeBookmark", groupId, id: bookmark.id })
                      }
                    >
                      <Trash2Icon className="size-3" />
                    </Button>
                  ) : null}
                </div>
              ))
            )}
            {canEdit ? (
              <>
                <MenuSeparator />
                <MenuItem
                  disabled={busy}
                  onClick={() => {
                    setActionError(null);
                    setModal({ _tag: "bookmark", folderId: folder.id });
                  }}
                >
                  <PlusIcon />
                  <T>Add bookmark to folder</T>
                </MenuItem>
                <MenuItem
                  disabled={busy}
                  onClick={() => {
                    setActionError(null);
                    setModal({ _tag: "folder", existing: folder });
                  }}
                >
                  <PencilIcon />
                  <T>Edit folder</T>
                </MenuItem>
                <MenuItem
                  disabled={busy}
                  onClick={() => void submit({ _tag: "removeFolder", groupId, id: folder.id })}
                >
                  <Trash2Icon />
                  <T>Remove folder</T>
                </MenuItem>
              </>
            ) : null}
          </MenuPopup>
        </Menu>
      ))}
      {canEdit ? (
        <Menu>
          <MenuTrigger
            render={<Button size="xs" variant="ghost-muted" aria-label={gt`Add a bookmark`} />}
          >
            <PlusIcon className="size-3.5" />
            <span>{hasAny ? gt`Add` : gt`Add a bookmark`}</span>
          </MenuTrigger>
          <MenuPopup align="start">
            <MenuItem
              onClick={() => {
                setActionError(null);
                setModal({ _tag: "bookmark" });
              }}
            >
              <Link2Icon />
              <T>Add a bookmark</T>
            </MenuItem>
            <MenuItem
              onClick={() => {
                setActionError(null);
                setModal({ _tag: "folder" });
              }}
            >
              <FolderPlusIcon />
              <T>Create a folder</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
      ) : null}
      {modal?._tag === "bookmark" ? (
        <BookmarkEditorDialog
          folders={folders}
          existing={modal.existing}
          initialFolderId={modal.folderId}
          busy={busy}
          error={actionError}
          onClose={() => setModal(null)}
          onSave={async (values) => {
            const ok = await submit({
              _tag: "upsertBookmark",
              groupId,
              ...(modal.existing ? { id: modal.existing.id } : {}),
              url: values.url,
              title: values.title,
              emoji: values.emoji,
              folderId: values.folderId || null,
            });
            if (ok) setModal(null);
          }}
        />
      ) : null}
      {modal?._tag === "folder" ? (
        <FolderEditorDialog
          existing={modal.existing}
          busy={busy}
          error={actionError}
          onClose={() => setModal(null)}
          onSave={async (values) => {
            const ok = await submit({
              _tag: "upsertFolder",
              groupId,
              ...(modal.existing ? { id: modal.existing.id } : {}),
              name: values.name,
              emoji: values.emoji,
            });
            if (ok) setModal(null);
          }}
        />
      ) : null}
    </div>
  );
}

function BookmarkChip({
  bookmark,
  canEdit,
  busy,
  onEdit,
  onRemove,
}: {
  readonly bookmark: PingBookmark;
  readonly canEdit: boolean;
  readonly busy: boolean;
  readonly onEdit: () => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  return (
    <span className="inline-flex h-6 max-w-56 items-center rounded-md border border-border/70 bg-messaging-elevated/60">
      <SharedTooltipTrigger
        label={bookmark.url}
        render={
          <a
            href={bookmark.url}
            target="_blank"
            rel="noopener noreferrer"
            className="flex min-w-0 items-center gap-1 px-2 py-0.5 text-foreground text-xs hover:underline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
          />
        }
      >
        {bookmark.emoji ? (
          <span aria-hidden className="shrink-0">
            {bookmark.emoji}
          </span>
        ) : (
          <Link2Icon aria-hidden className="size-3 shrink-0 text-messaging-muted" />
        )}
        <span className="truncate">{bookmark.title}</span>
      </SharedTooltipTrigger>
      {canEdit ? (
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                disabled={busy}
                aria-label={gt`Bookmark actions for ${{ title: bookmark.title }}`}
              />
            }
          >
            <MoreHorizontalIcon className="size-3" />
          </MenuTrigger>
          <MenuPopup align="start">
            <MenuItem onClick={onEdit}>
              <PencilIcon />
              <T>Edit</T>
            </MenuItem>
            <MenuItem onClick={onRemove}>
              <Trash2Icon />
              <T>Remove</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
      ) : null}
    </span>
  );
}

function BookmarkEditorDialog({
  folders,
  existing,
  initialFolderId,
  busy,
  error,
  onClose,
  onSave,
}: {
  readonly folders: ReadonlyArray<PingBookmarkFolder>;
  readonly existing?: PingBookmark | undefined;
  readonly initialFolderId?: string | undefined;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onClose: () => void;
  readonly onSave: (values: {
    readonly url: string;
    readonly title: string;
    readonly emoji: string;
    readonly folderId: string;
  }) => Promise<void>;
}) {
  const gt = useGT();
  const [url, setUrl] = useState(existing?.url ?? "");
  const [title, setTitle] = useState(existing?.title ?? "");
  const [emoji, setEmoji] = useState(existing?.emoji ?? "");
  const [folderId, setFolderId] = useState(existing?.folderId ?? initialFolderId ?? "");
  const [validation, setValidation] = useState<string | null>(null);

  const handleSubmit = async () => {
    const parsed = parseSafeHttpUrl(url);
    if (!parsed) {
      setValidation(gt`Enter a valid http:// or https:// link.`);
      return;
    }
    if (title.trim() === "") {
      setValidation(gt`Enter a title for this bookmark.`);
      return;
    }
    setValidation(null);
    await onSave({ url: parsed.href, title: title.trim(), emoji: emoji.trim(), folderId });
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{existing ? gt`Edit bookmark` : gt`Add a bookmark`}</DialogTitle>
          <DialogDescription>
            <T>Everyone in this conversation can see and open channel bookmarks.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="ping-bookmark-form"
            className="grid gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSubmit();
            }}
          >
            <label className="grid gap-1 text-sm">
              <T>Link</T>
              <Input
                autoFocus
                type="url"
                placeholder="https://…"
                value={url}
                onChange={(event) => setUrl(event.currentTarget.value)}
              />
            </label>
            <label className="grid gap-1 text-sm">
              <T>Title</T>
              <Input
                placeholder={gt`Design doc`}
                maxLength={120}
                value={title}
                onChange={(event) => setTitle(event.currentTarget.value)}
              />
            </label>
            <label className="grid gap-1 text-sm">
              <T>Emoji (optional)</T>
              <Input
                placeholder="📌"
                maxLength={16}
                value={emoji}
                onChange={(event) => setEmoji(event.currentTarget.value)}
              />
            </label>
            {folders.length > 0 ? (
              <label className="grid gap-1 text-sm">
                <T>Folder (optional)</T>
                <select
                  className="h-9 rounded-md border bg-background px-2 text-sm"
                  value={folderId}
                  onChange={(event) => setFolderId(event.currentTarget.value)}
                >
                  <option value="">{gt`No folder`}</option>
                  {folders.map((folder) => (
                    <option key={folder.id} value={folder.id}>
                      {folder.emoji ? `${folder.emoji} ${folder.name}` : folder.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            {validation || error ? (
              <p className="text-destructive text-sm" role="alert">
                {validation ?? error}
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form="ping-bookmark-form" disabled={busy}>
            {existing ? gt`Save` : gt`Add`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function FolderEditorDialog({
  existing,
  busy,
  error,
  onClose,
  onSave,
}: {
  readonly existing?: PingBookmarkFolder | undefined;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onClose: () => void;
  readonly onSave: (values: { readonly name: string; readonly emoji: string }) => Promise<void>;
}) {
  const gt = useGT();
  const [name, setName] = useState(existing?.name ?? "");
  const [emoji, setEmoji] = useState(existing?.emoji ?? "");
  const [validation, setValidation] = useState<string | null>(null);

  const handleSubmit = async () => {
    if (name.trim() === "") {
      setValidation(gt`Enter a folder name.`);
      return;
    }
    setValidation(null);
    await onSave({ name: name.trim(), emoji: emoji.trim() });
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{existing ? gt`Edit folder` : gt`Create a folder`}</DialogTitle>
          <DialogDescription>
            <T>Group related bookmarks together in the channel header.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="ping-bookmark-folder-form"
            className="grid gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSubmit();
            }}
          >
            <label className="grid gap-1 text-sm">
              <T>Folder name</T>
              <Input
                autoFocus
                placeholder={gt`Runbooks`}
                maxLength={80}
                value={name}
                onChange={(event) => setName(event.currentTarget.value)}
              />
            </label>
            <label className="grid gap-1 text-sm">
              <T>Emoji (optional)</T>
              <Input
                placeholder="📁"
                maxLength={16}
                value={emoji}
                onChange={(event) => setEmoji(event.currentTarget.value)}
              />
            </label>
            {validation || error ? (
              <p className="text-destructive text-sm" role="alert">
                {validation ?? error}
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form="ping-bookmark-folder-form" disabled={busy}>
            {existing ? gt`Save` : gt`Create`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
