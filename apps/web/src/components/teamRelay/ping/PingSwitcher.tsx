import { useAtomValue } from "@effect/atom-react";
import { isPingFeatureOn } from "@t3tools/client-runtime/ping-features";
import { pingSwitcherPeople, rankPingTargets } from "@t3tools/client-runtime/state/ping-search";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import { useLocation, useNavigate, useSearch } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { UserIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { isCommandPaletteOpen } from "~/commandPaletteBus";
import { resolveShortcutCommand } from "~/keybindings";
import { isTerminalFocused } from "~/lib/terminalFocus";
import { isPreviewFocused } from "~/lib/previewFocus";
import { selectFocusedTarget, useSplitViewStore } from "~/splitViewStore";
import { useTeamRelayChatEnvironmentId } from "../teamRelayAvailability";
import { useConversationItems } from "./PingSwitcherItems";
import { useServerConfigs } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { ITEM_ICON_CLASS } from "../../CommandPalette.logic";
import { CommandPaletteContent } from "../../CommandPaletteContent";
import { CommandPaletteResults } from "../../CommandPaletteResults";
import { CommandDialog, CommandDialogPopup } from "../../ui/command";
import { TeamRelaySearchDialog } from "../TeamRelaySearchDialog";
import { openMessagingDialog, useMessagingDialog } from "../messagingDialog";
import { usePingMessage } from "./PingDirectory";
import { Dialog, DialogPopup, DialogTitle, DialogHeader, DialogDescription } from "../../ui/dialog";
import { pingViewsOn } from "./pingViews";

const recents = new Map<EnvironmentId, readonly string[]>();

export function PingSwitcherHost() {
  const environmentId = useTeamRelayChatEnvironmentId();
  const configs = useServerConfigs();
  return environmentId && isPingFeatureOn(configs.get(environmentId), "search") ? (
    <PingSwitcherKeys key={environmentId} environmentId={environmentId} />
  ) : null;
}

function PingSwitcherKeys({ environmentId }: { environmentId: EnvironmentId }) {
  const allowed = useAtomValue(teamRelayEnvironment.chatAction.permissionAtom(environmentId));
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const dialog = useMessagingDialog();
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  const chat = pathname === "/ping/chat";
  const search = useSearch({ strict: false }) as { c?: string };
  const current = chat ? search.c : pathname;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Remember the destination we left even when leaving Ping unmounts this host.
  useEffect(
    () => () => {
      if (current)
        recents.set(
          environmentId,
          [current, ...(recents.get(environmentId) ?? []).filter((key) => key !== current)].slice(
            0,
            20,
          ),
        );
    },
    [environmentId, current],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Register only on Ping pages. Chat already owns its find shortcut.
  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if (
        !allowed ||
        event.defaultPrevented ||
        event.isComposing ||
        isCommandPaletteOpen() ||
        dialog
      )
        return;
      if (
        chat ||
        pathname === "/ping/people" ||
        pathname === "/ping/org" ||
        pathname === "/ping/compliance"
      ) {
        const focused = selectFocusedTarget(useSplitViewStore.getState());
        if (focused && focused.kind !== "messaging-chat" && focused.kind !== "messaging-manage")
          return;
      }
      const command = resolveShortcutCommand(event, keybindings, {
        matchCommand: (c) =>
          c === "messaging.switcher" || (!chat && (c === "chat.find" || c === "messaging.search")),
        readContext: () => ({
          terminalFocus: isTerminalFocused(),
          previewFocus: isPreviewFocused(),
          messagingFocus: true,
        }),
      });
      if (
        command !== "messaging.switcher" &&
        command !== "messaging.search" &&
        command !== "chat.find"
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      openMessagingDialog(command === "messaging.switcher" ? "switcher" : "search");
    };
    window.addEventListener("keydown", handle, true);
    return () => window.removeEventListener("keydown", handle, true);
  }, [allowed, chat, keybindings, dialog, pathname]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The global dialog must not reopen after leaving Ping or disabling search.
  useEffect(() => () => openMessagingDialog(null), []);
  const switcher = dialog === "switcher";
  const overview = useEnvironmentQuery(
    allowed && (switcher || (!chat && dialog === "search"))
      ? teamRelayEnvironment.chatOverview({ environmentId, input: {} })
      : null,
  );
  const close = () => openMessagingDialog(null);
  if (!allowed) return null;
  if (!chat && dialog === "search" && !overview.data)
    return <SearchLoading close={close} error={overview.error} />;
  if (switcher)
    return (
      <Switcher {...{ environmentId, close }} overview={overview.data} error={overview.error} />
    );
  if (!chat && dialog === "search" && overview.data)
    return (
      <TeamRelaySearchDialog
        {...{ environmentId }}
        overview={overview.data}
        currentGroupId={null}
        onClose={close}
        onJump={(groupId, m) =>
          void navigate({ to: "/ping/chat", search: { c: "g:" + groupId, m } })
        }
      />
    );
  return null;
}

function Switcher({
  environmentId,
  overview,
  error,
  close,
}: {
  environmentId: EnvironmentId;
  overview: TeamRelayChatOverview | null;
  error: string | null;
  close: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const config = useServerConfigs().get(environmentId);
  const navigate = useNavigate();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const [recent] = useState(() => recents.get(environmentId) ?? []);
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState<string | null>(null);
  const dm = usePingMessage(environmentId, close);
  const rows = useConversationItems(overview);
  const views = pingViewsOn(config).views.map((view) => ({
    key: view.to,
    title: m(view.label),
    kind: "action" as const,
    value: "view:" + view.id,
    searchTerms: [view.id],
    icon: <view.icon className={ITEM_ICON_CLASS} />,
    run: async () => {
      close();
      await navigate({ to: view.to });
    },
  }));
  const people = (overview ? pingSwitcherPeople(overview) : []).map((p) => ({
    key: "person:" + p.pubkey,
    title: p.displayName,
    kind: "action" as const,
    value: "person:" + p.pubkey,
    searchTerms: [p.displayName],
    description: gt`Message`,
    icon: <UserIcon className={ITEM_ICON_CLASS} />,
    run: () => dm.message(p.pubkey),
  }));
  const targets = [
    ...rows.map((row) => ({
      ...row,
      run: async () => {
        close();
        await row.run();
      },
    })),
    ...views,
    ...people,
  ];
  const items = rankPingTargets(targets, query, recent).slice(0, 50);
  const label = gt`Ping quick switcher`;
  return (
    <CommandDialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <CommandDialogPopup
        aria-label={label}
        className="overflow-hidden"
        onBackdropPointerDown={close}
      >
        <CommandPaletteContent
          aria-label={label}
          autoHighlight="always"
          escapeLabel={gt`Close`}
          footerActionLabel={gt`Open`}
          inputProps={{ placeholder: gt`Jump to a conversation, person or view…` }}
          mode="none"
          items={items.map((item) => item.value)}
          value={query}
          onItemHighlighted={(value) => setHighlight(typeof value === "string" ? value : null)}
          onValueChange={(value) => {
            setHighlight(null);
            setQuery(value);
          }}
        >
          {dm.failure || error ? (
            <p className="px-3 py-2 text-destructive text-sm" role="alert">
              {dm.failure || error}
            </p>
          ) : null}
          <CommandPaletteResults
            groups={items.length ? [{ value: "ping", label, items }] : []}
            highlightedItemValue={
              items.some((i) => i.value === highlight) ? highlight : (items[0]?.value ?? null)
            }
            isActionsOnly={false}
            keybindings={keybindings}
            onExecuteItem={(item) => {
              if (item.kind === "action" && !dm.busy) void item.run();
            }}
            emptyStateMessage={!overview && !error ? gt`Loading Ping…` : gt`No matches in Ping.`}
          />
        </CommandPaletteContent>
      </CommandDialogPopup>
    </CommandDialog>
  );
}

function SearchLoading({ error, close }: { error: string | null; close: () => void }) {
  const gt = useGT();
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{gt`Search Ping`}</DialogTitle>
          <DialogDescription>{error ?? gt`Loading Ping…`}</DialogDescription>
        </DialogHeader>
      </DialogPopup>
    </Dialog>
  );
}
