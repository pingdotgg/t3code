import { moveConversation, type PingLayout } from "@t3tools/client-runtime/state/ping-sidebar";
import type { MessagingConversationRow } from "@t3tools/client-runtime/state/team-relay-messaging";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useRouter } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  Columns2Icon,
  CopyIcon,
  ExternalLinkIcon,
  FolderInputIcon,
  InfoIcon,
  LinkIcon,
  ListFilterIcon,
  LogOutIcon,
  PlusIcon,
  Rows2Icon,
  StarIcon,
  Undo2Icon,
  XIcon,
} from "lucide-react";

import { buildSplitContextMenuItems, runSplitContextMenuAction } from "../split/openInSplit";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemLabel,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
} from "../ui/menu";
import { toastManager } from "../ui/toast";
import { MessagingNotifyMenu } from "./MessagingNotifyMenu";
import type { SectionEditor } from "./PingSectionDialog";
import { isElectron } from "~/env";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";

export interface PingMenuTarget {
  readonly row: MessagingConversationRow & { readonly muted: boolean };
  readonly anchor: HTMLElement | { getBoundingClientRect: () => DOMRect };
  readonly trigger: HTMLElement;
}

export function PingConversationMenu({
  environmentId,
  target,
  layout,
  change,
  edit,
  details,
  close,
  onMutedChange,
  onMoveUp,
  onMoveDown,
}: {
  readonly environmentId: EnvironmentId;
  readonly target: PingMenuTarget;
  readonly layout: PingLayout;
  readonly change: (next: PingLayout) => void;
  readonly edit: (editor: SectionEditor) => void;
  readonly details: (leave: boolean) => void;
  readonly close: () => void;
  /** Only while mutes follow the person. */
  readonly onMutedChange?: ((muted: boolean) => void) | undefined;
  /** The two below come with the synced sidebar. */
  readonly onMoveUp?: (() => void) | undefined;
  readonly onMoveDown?: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const router = useRouter();
  const { row } = target;
  const { key, title, kind } = row;
  const channel = kind === "public" || kind === "private";
  const starredLabel = gt`Starred`;
  const pinned = layout.pinnedConversations.includes(key);
  const current = layout.custom.find((section) => section.keys.includes(key));
  const split = { kind: "messaging-chat", environmentId, conversationKey: key } as const;
  const items = buildSplitContextMenuItems(split, m);
  const { copyToClipboard } = useCopyToClipboard({
    onCopy: () => toastManager.add({ type: "success", title: gt`Copied` }),
    onError: () => toastManager.add({ type: "error", title: gt`Couldn't copy to clipboard.` }),
  });
  const location = router.buildLocation({ to: "/ping/chat", search: { c: key } });
  const href = new URL(router.history.createHref(location.publicHref), window.location.href).href;
  const move = (destination: string | null) => change(moveConversation(layout, key, destination));
  return (
    <Menu open onOpenChange={(open) => !open && close()}>
      <MenuPopup
        anchor={target.anchor}
        align="start"
        sideOffset={0}
        finalFocus={() => target.trigger}
        className="w-64"
      >
        {channel ? (
          <MenuItem onClick={() => details(false)}>
            <InfoIcon />
            {gt`Channel details`}
          </MenuItem>
        ) : null}
        <MenuSub>
          <MenuSubTrigger>
            <CopyIcon />
            {gt`Copy`}
          </MenuSubTrigger>
          <MenuSubPopup>
            <MenuItem onClick={() => copyToClipboard(href, undefined)}>
              <LinkIcon />
              {gt`Copy link`}
            </MenuItem>
            <MenuItem onClick={() => copyToClipboard(title, undefined)}>
              <CopyIcon />
              {gt`Copy name`}
            </MenuItem>
          </MenuSubPopup>
        </MenuSub>
        <MenuSub>
          <MenuSubTrigger disabled={target.row.muted}>
            <FolderInputIcon />
            {channel ? gt`Move channel` : gt`Move conversation`}
          </MenuSubTrigger>
          <MenuSubPopup className="w-56">
            <MenuGroup>
              <MenuGroupLabel>{gt`Move to`}</MenuGroupLabel>
              <MenuItem onClick={() => move("pinned")}>
                <StarIcon />
                {gt`Starred`}
                {pinned ? <CheckIcon className="ms-auto" /> : null}
              </MenuItem>
              {layout.custom.map((section) => (
                <MenuItem key={section.id} onClick={() => move(section.id)}>
                  {section.emoji ? <span aria-hidden>{section.emoji}</span> : null}
                  <MenuItemLabel>{section.name}</MenuItemLabel>
                  {section === current ? <CheckIcon className="ms-auto" /> : null}
                </MenuItem>
              ))}
            </MenuGroup>
            <MenuSeparator />
            <MenuItem onClick={() => edit({ mode: "new", key })}>
              <PlusIcon />
              {gt`Create new section`}
            </MenuItem>
            {pinned || current ? (
              <MenuItem onClick={() => move(null)}>
                <Undo2Icon />
                <MenuItemLabel>{gt`Remove from ${{ name: pinned ? starredLabel : current?.name }}`}</MenuItemLabel>
              </MenuItem>
            ) : null}
            <MenuItem onClick={() => edit({ mode: "manage" })}>
              <ListFilterIcon />
              {gt`Edit all sections`}
            </MenuItem>
          </MenuSubPopup>
        </MenuSub>
        {onMoveUp ? (
          <MenuItem onClick={onMoveUp}>
            <ArrowUpIcon />
            {gt`Move up`}
          </MenuItem>
        ) : null}
        {onMoveDown ? (
          <MenuItem onClick={onMoveDown}>
            <ArrowDownIcon />
            {gt`Move down`}
          </MenuItem>
        ) : null}
        <MenuSeparator />
        <MessagingNotifyMenu
          inline
          conversationKey={key}
          kind={kind}
          muted={onMutedChange ? row.muted : undefined}
          onMutedChange={onMutedChange}
        />
        {items.length || !isElectron ? <MenuSeparator /> : null}
        {items.map((item) => (
          <MenuItem
            key={item.id}
            disabled={item.disabled === true}
            onClick={() => runSplitContextMenuAction(item.id, split, title)}
          >
            {item.id === "open-in-split-below" ? (
              <Rows2Icon />
            ) : item.id === "close-split-pane" ? (
              <XIcon />
            ) : (
              <Columns2Icon />
            )}
            {item.label}
          </MenuItem>
        ))}
        {!isElectron ? (
          <MenuItem onClick={() => window.open(href, "_blank", "noopener,noreferrer,popup")}>
            <ExternalLinkIcon />
            {gt`Open in new window`}
          </MenuItem>
        ) : null}
        {channel ? (
          <>
            <MenuSeparator />
            <MenuItem variant="destructive" onClick={() => details(true)}>
              <LogOutIcon />
              {gt`Leave channel`}
            </MenuItem>
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}
