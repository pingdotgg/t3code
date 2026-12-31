import { SearchHits } from "./ping/PingSearchHits";
import { isPingFeatureOn } from "@t3tools/client-runtime/ping-features";
import { useServerConfigs } from "~/state/entities";
import { PingSearch } from "./ping/PingSearch";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  TeamRelayChatOverview,
  TeamRelayChatSearchHit,
} from "@t3tools/contracts/teamRelayChat";
import { T, useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";

import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { channelTitle } from "./teamRelayChat.logic";
import { useTeamRelayChatAction } from "./useTeamRelayChatAction";

const DEBOUNCE_MS = 200;

/**
 * Messaging search (Mod+F while Messaging is open). The relay searches only what this person
 * may read; scoping goes in the request's fields, never in the query text.
 */
export interface SearchProps {
  readonly environmentId: EnvironmentId;
  readonly overview: TeamRelayChatOverview;
  /** The channel on screen, offered as a scope. */
  readonly currentGroupId: string | null;
  readonly initialQuery?: string;
  readonly onClose: () => void;
  readonly onJump: (groupId: string, messageId: string) => void;
}

export function TeamRelaySearchDialog(props: SearchProps) {
  const config = useServerConfigs().get(props.environmentId);
  if (isPingFeatureOn(config, "search"))
    return (
      <PingSearch
        key={JSON.stringify([props.environmentId, props.overview.me, props.initialQuery])}
        {...props}
        files={isPingFeatureOn(config, "files")}
      />
    );
  return <LegacySearch {...props} />;
}

function LegacySearch({
  environmentId,
  overview,
  currentGroupId,
  initialQuery = "",
  onClose,
  onJump,
}: SearchProps) {
  const gt = useGT();
  const { act, failure, busy } = useTeamRelayChatAction(environmentId);
  const [query, setQuery] = useState(initialQuery);
  const [here, setHere] = useState(currentGroupId !== null && initialQuery.trim() === "");
  const [hits, setHits] = useState<ReadonlyArray<TeamRelayChatSearchHit> | null>(null);
  const [searched, setSearched] = useState("");
  const [active, setActive] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel the pending relay search when the dialog closes.
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  const search = async (text: string, scoped: boolean) => {
    if (timer.current !== null) clearTimeout(timer.current);
    const trimmed = text.trim();
    if (trimmed === "") {
      setHits(null);
      return;
    }
    const result = await act({
      _tag: "search",
      search: {
        query: trimmed,
        limit: 50,
        ...(scoped && currentGroupId !== null ? { groupIds: [currentGroupId] } : {}),
      },
    });
    setSearched(trimmed);
    setActive(0);
    setHits(result?.found ?? []);
  };
  const schedule = (text: string, scoped: boolean) => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => void search(text, scoped), DEBOUNCE_MS);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fires the server search when opened with a pre-filled query from the sidebar search row
  useEffect(() => {
    const trimmed = initialQuery.trim();
    if (trimmed === "") return;
    let cancelled = false;
    void act({ _tag: "search", search: { query: trimmed, limit: 50 } }).then((result) => {
      if (cancelled) return;
      setSearched(trimmed);
      setActive(0);
      setHits(result?.found ?? []);
    });
    return () => {
      cancelled = true;
    };
  }, [act, initialQuery]);

  const jump = (hit: TeamRelayChatSearchHit) => {
    onJump(hit.groupId, hit.message.id);
    onClose();
  };
  const channelName = (groupId: string) => {
    const channel = overview.channels.find((c) => c.groupId === groupId);
    if (!channel) return groupId;
    const title = channelTitle(channel, overview);
    return channel.kind === "public" ? `#${title}` : title;
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>Search Ping</T>
          </DialogTitle>
          <DialogDescription>
            <T>Searches the channels and DMs you can read. Confidential DMs aren't searched.</T>
          </DialogDescription>
          <Input
            autoFocus
            className="mt-2"
            aria-label={gt`Search messages`}
            placeholder={gt`Search messages`}
            value={query}
            maxLength={256}
            onChange={(event) => {
              setQuery(event.currentTarget.value);
              schedule(event.currentTarget.value, here);
            }}
            onKeyDown={(event) => {
              const list = hits ?? [];
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                if (list.length === 0) return;
                event.preventDefault();
                const step = event.key === "ArrowDown" ? 1 : -1;
                setActive((active + step + list.length) % list.length);
              } else if (event.key === "Enter") {
                event.preventDefault();
                const hit = list[active];
                if (hit && searched === query.trim()) jump(hit);
                else void search(query, here);
              }
            }}
          />
          {currentGroupId !== null ? (
            <label className="flex items-center gap-2 text-sm">
              <Switch
                size="sm"
                checked={here}
                onCheckedChange={(checked) => {
                  setHere(checked);
                  schedule(query, checked);
                }}
              />
              {gt`Only in ${{ channel: channelName(currentGroupId) }}`}
            </label>
          ) : null}
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-3">
            {failure ? (
              <p className="text-destructive text-sm" role="alert">
                {failure}
              </p>
            ) : busy ? (
              <p className="text-messaging-muted text-sm" role="status">
                {gt`Searching…`}
              </p>
            ) : hits !== null && hits.length === 0 ? (
              <p className="text-messaging-muted text-sm" role="status">
                {gt`No messages matched "${{ query: searched }}" in conversations you can see.`}
              </p>
            ) : null}
            {hits !== null && hits.length > 0 ? (
              <SearchHits {...{ hits, overview, active, setActive, jump, searched }} />
            ) : null}
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
