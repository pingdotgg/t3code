import type { HuddleCallState } from "@t3tools/client-runtime/state/ping-huddle-call";
import type { TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import { T, useGT, useMessages } from "gt-react";
import { UserPlusIcon } from "lucide-react";
import { useState } from "react";

import { useEnvironmentQuery } from "~/state/query";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../../ui/popover";
import { TeamRelayAvatar } from "../TeamRelayAvatar";
import { personKey } from "../teamRelayAvatar.logic";
import { otherPeople } from "../teamRelayChat.logic";
import { useTeamRelayChatAction } from "../useTeamRelayChatAction";
import { huddleCall } from "./pingHuddleClient";

/** Enough to scroll through; the search finds the rest. */
const SHOWN_PEOPLE = 50;

/** Rings people. Someone outside the conversation is added to it first: the relay requires it. */
export function PingHuddleInvite({
  call,
  overview,
}: {
  readonly call: HuddleCallState;
  readonly overview: TeamRelayChatOverview;
}) {
  const gt = useGT();
  const { people } = overview;
  const { refresh } = useEnvironmentQuery(
    teamRelayEnvironment.chatOverview({ environmentId: call.environmentId, input: {} }),
    useMessages(),
  );
  const { act, busy, failure, setFailure } = useTeamRelayChatAction(call.environmentId);
  const [query, setQuery] = useState("");
  const [rung, setRung] = useState<ReadonlyArray<string>>([]);

  const channel = overview.channels.find(({ groupId }) => groupId === call.groupId);
  /** A DM is with the people it is with. */
  const canAdd = channel !== undefined && channel.kind !== "dm";
  const members = new Set(channel?.members.map((member) => personKey(member, people)));
  const present = new Set(call.participants.map(({ pubkey }) => personKey(pubkey, people)));
  const declined = new Set(call.declined.map((pubkey) => personKey(pubkey, people)));
  const needle = query.trim().toLowerCase();
  const matches = otherPeople(overview)
    .filter(
      (person) =>
        person.bot !== true &&
        (canAdd || members.has(person.pubkey)) &&
        !present.has(person.pubkey) &&
        person.displayName.toLowerCase().includes(needle),
    )
    .sort((a, b) => Number(members.has(b.pubkey)) - Number(members.has(a.pubkey)));

  const ring = async (person: string) => {
    setFailure(null);
    // Each of their computers that is in the conversation; the relay refuses any other.
    const isTheirs = (pubkey: string) => personKey(pubkey, people) === person;
    let keys = channel?.members.filter(isTheirs) ?? [];
    if (keys.length === 0) {
      keys = [person];
      const added = await act({ _tag: "putUser", groupId: call.groupId, people: keys });
      if (added === null) return;
      refresh();
    }
    const refused = await huddleCall.ring(keys, isTheirs);
    setFailure(refused);
    if (refused === null) setRung((before) => [...before, person]);
  };

  return (
    <Popover>
      <PopoverTrigger
        render={<Button size="icon-sm" variant="outline" aria-label={gt`Invite people`} />}
      >
        <UserPlusIcon />
      </PopoverTrigger>
      <PopoverPopup align="end" className="w-72">
        <div className="grid gap-2">
          <PopoverTitle>
            <T>Invite people</T>
          </PopoverTitle>
          <Input
            value={query}
            aria-label={gt`Find a person`}
            placeholder={gt`Find a person`}
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
          {failure ? (
            <p role="alert" className="text-destructive text-sm">
              {failure}
            </p>
          ) : null}
          <ul aria-label={gt`People to invite`} className="grid max-h-64 gap-1 overflow-y-auto">
            {matches.slice(0, SHOWN_PEOPLE).map(({ pubkey, displayName: name }) => {
              const isMember = members.has(pubkey);
              const isDeclined = declined.has(pubkey);
              return (
                <li key={pubkey} className="flex min-h-8 items-center gap-2 text-sm">
                  <TeamRelayAvatar pubkey={pubkey} people={people} size={24} surface="elevated" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{name}</span>
                    {isDeclined ? (
                      <span role="status" className="block text-messaging-muted text-xs">
                        <T>Declined</T>
                      </span>
                    ) : null}
                  </span>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    aria-label={
                      isMember
                        ? gt`Ring ${{ name }}`
                        : gt`Add ${{ name }} to the conversation and ring them`
                    }
                    onClick={() => void ring(pubkey)}
                  >
                    {!isMember
                      ? gt`Add and ring`
                      : rung.includes(pubkey)
                        ? gt`Ring again`
                        : gt`Ring`}
                  </Button>
                </li>
              );
            })}
          </ul>
          {canAdd ? (
            <p className="text-messaging-muted text-xs">
              <T>Someone you add stays in the conversation and can read its messages.</T>
            </p>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
