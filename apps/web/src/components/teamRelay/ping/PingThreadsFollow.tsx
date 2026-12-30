import { useGT } from "gt-react";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { isPingFeatureOn } from "@t3tools/client-runtime/ping-features";
import {
  inboxPeople,
  participates,
  saveThreadRead,
} from "@t3tools/client-runtime/state/ping-inbox";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";

import { BellIcon, BellOffIcon } from "lucide-react";
import { useContext, useEffect, useEffectEvent, useRef } from "react";
import { useEnvironmentQuery } from "~/state/query";
import { useServerConfigs } from "~/state/entities";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useInboxUpdate } from "./PingActivityUpdate";
import { Button } from "../../ui/button";
import { MenuItem } from "../../ui/menu";
import type { TeamRelayMessageItem } from "../teamRelayChat.logic";

export interface PingThreadContext {
  readonly environmentId: EnvironmentId;
  readonly groupId: string;
  readonly overview: TeamRelayChatOverview;
  readonly items: readonly TeamRelayMessageItem[];
}
type Props = PingThreadContext & { readonly rootId: string; readonly drawer?: boolean };

/** A permalink's channel page can miss replies far from its root. Keep live edits and removals. */
export function usePingThreadItems(
  environmentId: EnvironmentId,
  groupId: string,
  rootId: string,
  items: readonly TeamRelayMessageItem[],
) {
  const on = isPingFeatureOn(useServerConfigs().get(environmentId), "threads");
  const page = useEnvironmentQuery(
    on
      ? teamRelayEnvironment.chatHistory({
          environmentId,
          input: {
            conversation: { _tag: "group", groupId },
            threadRootId: rootId,
          },
        })
      : null,
  );
  if (!on || !page.data) return items;
  const byId = new Map(
    page.data.messages.map((message) => [message.id, { message, id: message.id, removed: false }]),
  );
  for (const item of items)
    if (item.id === rootId || item.message.rootId === rootId) byId.set(item.id, item);
  return [...byId.values()].sort(
    (a, b) => a.message.createdAt - b.message.createdAt || a.id.localeCompare(b.id),
  );
}

export function PingThreadsFollow({
  environmentId,
  groupId,
  rootId,
  items,
  overview,
  drawer,
}: Props) {
  const gt = useGT();
  const id = groupId + ":" + rootId;
  const allowed = useAtomValue(teamRelayEnvironment.updatePingState.permissionAtom(environmentId));
  const registry = useContext(RegistryContext);
  const atom = teamRelayEnvironment.pingEntry(environmentId, "threads", id);
  const entry = useAtomValue(atom);
  const ready = useAtomValue(teamRelayEnvironment.pingDocument(environmentId, "threads"), Boolean);
  const update = useInboxUpdate(environmentId);
  const messages = items
    .filter((i) => !i.removed && (i.id === rootId || i.message.rootId === rootId))
    .map((i) => i.message);
  const follow = entry?.value.follow ?? participates(inboxPeople(overview).mine, messages);
  const last = messages.at(-1)?.createdAt;
  const importedRead = useAtomValue(
    teamRelayEnvironment.pingEntry(environmentId, "threads", "read:" + id),
  );
  const readAt = Math.max(entry?.value.readAt ?? 0, importedRead?.value.readAt ?? 0);
  const attempted = useRef<number | null>(null);
  const markRead = useEffectEvent((at: number) => {
    if (attempted.current === at) return;
    attempted.current = at;
    void saveThreadRead(
      id,
      at,
      () => registry.get(atom),
      (change, retry) => update({ doc: "threads", changes: [change] }, retry),
    );
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Sync the newest loaded reply while the drawer is open, without overwriting another device's unfollow.
  useEffect(() => {
    if (allowed && ready && drawer && last && last * 1000 > readAt) markRead(last * 1000);
  }, [allowed, ready, drawer, last, readAt]);
  if (!allowed || !ready) return null;
  const toggle = () =>
    void update({
      doc: "threads",
      changes: [{ id, value: { follow: !follow, readAt: Math.max(readAt, (last ?? 0) * 1000) } }],
    });
  const label = follow ? gt`Unfollow thread` : gt`Follow thread`;
  const icon = follow ? <BellOffIcon /> : <BellIcon />;
  return drawer ? (
    <Button size="icon-sm" variant="ghost" aria-label={label} title={label} onClick={toggle}>
      {icon}
    </Button>
  ) : (
    <MenuItem onClick={toggle}>
      {icon}
      {label}
    </MenuItem>
  );
}
