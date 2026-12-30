import type { TeamRelayLiveState } from "@t3tools/client-runtime/state/team-relay";
import { messageAvatars } from "@t3tools/client-runtime/state/team-relay-messaging";
import { cardFor, cardKeys, personStatus } from "@t3tools/client-runtime/state/team-relay-people";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  TeamRelayChatOverview,
  TeamRelayPresenceStatus,
} from "@t3tools/contracts/teamRelayChat";
import type {
  TeamRelayMyProfilePatch,
  TeamRelayPersonCard,
} from "@t3tools/contracts/teamRelayPeople";
import { useGT } from "gt-react";
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";

import { useEnvironmentQuery } from "~/state/query";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useAtomCommand } from "~/state/use-atom-command";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { displayName } from "./teamRelayChat.logic";
import { personKey, personOf, presenceOf } from "./teamRelayAvatar.logic";
import { TeamRelayPhotosContext } from "./TeamRelayAvatar";
import {
  BotCardView,
  PersonCardView,
  ProfileEditDialog,
  ProfilePanelView,
  StatusDialog,
  type ProfileViewer,
} from "./TeamRelayProfileViews";

interface PeopleContextValue {
  readonly environmentId: EnvironmentId;
  readonly overview: TeamRelayChatOverview;
  readonly cards: ReadonlyArray<TeamRelayPersonCard> | undefined;
  readonly trusphere: boolean;
  readonly live: TeamRelayLiveState | null;
  readonly now: number;
  readonly onMessage: ((pubkey: string) => void) | undefined;
  readonly openProfile: (pubkey: string) => void;
}

const PeopleContext = createContext<PeopleContextValue | null>(null);

/**
 * People cards for everything inside: one batched TruSphere lookup for everyone this person can
 * see (the server caches it), live statuses from the conversation's subscription, and the full
 * profile panel. Without TruSphere, cards fall back to what the relay knows.
 */
export function TeamRelayPeopleProvider({
  environmentId,
  overview,
  live,
  now,
  onMessage,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly overview: TeamRelayChatOverview;
  readonly live: TeamRelayLiveState | null;
  readonly now: number;
  readonly onMessage?: ((pubkey: string) => void) | undefined;
  readonly children: ReactNode;
}) {
  const pubkeys = cardKeys(overview.people);
  const cards = useEnvironmentQuery(
    pubkeys.length === 0
      ? null
      : teamRelayEnvironment.personCards({ environmentId, input: { pubkeys } }),
  );
  const [panel, setPanel] = useState<string | null>(null);
  const trusphere = cards.data?.source === "trusphere";
  const value: PeopleContextValue = {
    environmentId,
    overview,
    cards: trusphere ? cards.data?.cards : undefined,
    trusphere,
    live,
    now,
    onMessage,
    openProfile: (pubkey) => setPanel(personKey(pubkey, overview.people)),
  };
  const avatars = messageAvatars(overview.people, value.cards);
  const photoOf = (pubkey: string) => avatars(pubkey).picture;
  return (
    <PeopleContext value={value}>
      <TeamRelayPhotosContext value={photoOf}>{children}</TeamRelayPhotosContext>
      {trusphere ? <FillTimeZone environmentId={environmentId} /> : null}
      <TeamRelayProfilePanel
        pubkey={panel}
        onClose={() => setPanel(null)}
        onRefreshCards={() => cards.refresh()}
      />
    </PeopleContext>
  );
}

/** Nothing sets `User.timeZone` yet, so one's own is filled from this device once, when empty. */
function FillTimeZone({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const mine = useEnvironmentQuery(teamRelayEnvironment.myProfile({ environmentId, input: {} }));
  const update = useAtomCommand(teamRelayEnvironment.updateMyProfile, { reportFailure: false });
  const sent = useRef(false);
  const missing = mine.data?.source === "trusphere" && mine.data.profile?.timeZone === null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Writes this device's time zone to TruSphere once when the profile has none.
  useEffect(() => {
    if (!missing || sent.current) return;
    sent.current = true;
    void update({
      environmentId,
      input: { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone },
    });
  }, [missing, environmentId, update]);
  return null;
}

/**
 * A person's card when their name or avatar is clicked: who they are, whether they're around,
 * their status and local time, and ways on (Message, View full profile). Bots get a bot card.
 */
export function TeamRelayPersonPopover({
  pubkey,
  overview,
  presence,
  trigger,
  onMessage,
}: {
  readonly pubkey: string;
  readonly overview: TeamRelayChatOverview;
  /** Defaults to what the surrounding conversation's subscription knows. */
  readonly presence?: TeamRelayPresenceStatus | undefined;
  readonly trigger: ReactElement;
  readonly onMessage?: ((pubkey: string) => void) | undefined;
}) {
  const gt = useGT();
  const people = useContext(PeopleContext);
  const name = displayName(pubkey, overview.people);
  const person = personOf(pubkey, overview.people);
  const me = personKey(pubkey, overview.people) === overview.me;
  const card = person?.bot ? undefined : cardFor(pubkey, overview.people, people?.cards);
  const message = onMessage ?? people?.onMessage;
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={400}
        render={
          <button
            type="button"
            aria-label={gt`Profile of ${{ name }}`}
            className="cursor-pointer rounded-md text-start outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          />
        }
      >
        {trigger}
      </PopoverTrigger>
      <PopoverPopup align="start" className="w-80">
        {person?.bot ? (
          <BotPopoverContent pubkey={pubkey} overview={overview} />
        ) : (
          <PersonCardView
            pubkey={pubkey}
            people={overview.people}
            person={person}
            card={card}
            status={personStatus(
              pubkey,
              overview.people,
              card,
              people?.live?.statuses,
              people?.now ?? 0,
            )}
            presence={
              presence ?? presenceOf(pubkey, overview.people, people?.live?.presence, people?.now)
            }
            now={people?.now ?? 0}
            me={me}
            onMessage={message ? () => message(pubkey) : undefined}
            onViewProfile={people ? () => people.openProfile(pubkey) : undefined}
          />
        )}
      </PopoverPopup>
    </Popover>
  );
}

function BotPopoverContent({
  pubkey,
  overview,
}: {
  readonly pubkey: string;
  readonly overview: TeamRelayChatOverview;
}) {
  const people = useContext(PeopleContext);
  const environmentId = people?.environmentId ?? null;
  const bots = useEnvironmentQuery(
    environmentId ? teamRelayEnvironment.bots({ environmentId, input: {} }) : null,
  );
  const status = useEnvironmentQuery(
    environmentId ? teamRelayEnvironment.status({ environmentId, input: {} }) : null,
  );
  const bot = bots.data?.find((candidate) => candidate.pubkey === pubkey);
  const myId = status.data?.identity?.personId;
  return (
    <BotCardView
      pubkey={pubkey}
      people={overview.people}
      person={personOf(pubkey, overview.people)}
      bot={bot}
      mine={bot !== undefined && myId !== undefined && bot.ownerId === myId}
    />
  );
}

/** Opens a person's full profile from anywhere inside the provider; a no-op outside it. */
export function useOpenTeamRelayProfile() {
  return useContext(PeopleContext)?.openProfile;
}

function TeamRelayProfilePanel({
  pubkey,
  onClose,
  onRefreshCards,
}: {
  readonly pubkey: string | null;
  readonly onClose: () => void;
  readonly onRefreshCards: () => void;
}) {
  const gt = useGT();
  return (
    <Sheet open={pubkey !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetPopup side="right" className="overflow-y-auto">
        <SheetHeader>
          <SheetTitle>{gt({ context: "heading, a person's profile panel" })`Profile`}</SheetTitle>
        </SheetHeader>
        {pubkey ? (
          <ProfilePanelBody
            key={pubkey}
            pubkey={pubkey}
            onClose={onClose}
            onRefreshCards={onRefreshCards}
          />
        ) : null}
      </SheetPopup>
    </Sheet>
  );
}

function ProfilePanelBody({
  pubkey,
  onClose,
  onRefreshCards,
}: {
  readonly pubkey: string;
  readonly onClose: () => void;
  readonly onRefreshCards: () => void;
}) {
  const people = useContext(PeopleContext)!;
  const { overview, environmentId } = people;
  const person = personOf(pubkey, overview.people);
  const own = personKey(pubkey, overview.people) === overview.me;
  const bot = person?.bot === true;
  const full = useEnvironmentQuery(
    people.trusphere && !bot
      ? teamRelayEnvironment.personProfile({ environmentId, input: { pubkey } })
      : null,
  );
  const mine = useEnvironmentQuery(
    own && people.trusphere ? teamRelayEnvironment.myProfile({ environmentId, input: {} }) : null,
  );
  const update = useAtomCommand(teamRelayEnvironment.updateMyProfile);
  const [viewer, setViewer] = useState<ProfileViewer>("self");
  const [editing, setEditing] = useState(false);
  const [settingStatus, setSettingStatus] = useState(false);
  const card = cardFor(pubkey, overview.people, people.cards);
  const profile = full.data?.profile ?? card;
  const status = personStatus(pubkey, overview.people, profile, people.live?.statuses, people.now);
  const myProfile = mine.data?.profile ?? null;

  const save = async (patch: TeamRelayMyProfilePatch) => {
    const result = await update({ environmentId, input: patch });
    if (result._tag !== "Success") return false;
    full.refresh();
    onRefreshCards();
    return true;
  };

  if (bot)
    return (
      <div className="px-6 pb-6">
        <BotPopoverContent pubkey={pubkey} overview={overview} />
      </div>
    );
  return (
    <>
      <ProfilePanelView
        pubkey={pubkey}
        people={overview.people}
        person={person}
        profile={profile}
        status={status}
        presence={presenceOf(pubkey, overview.people, people.live?.presence, people.now)}
        now={people.now}
        own={
          own && myProfile
            ? {
                viewer,
                showMobile: myProfile.showMobile,
                onViewerChange: setViewer,
                onEdit: () => setEditing(true),
                onSetStatus: () => setSettingStatus(true),
              }
            : undefined
        }
        onMessage={
          people.onMessage && !own
            ? () => {
                people.onMessage?.(pubkey);
                onClose();
              }
            : undefined
        }
        onOpenPerson={people.openProfile}
      />
      {myProfile ? (
        <>
          <ProfileEditDialog
            key={editing ? "open" : "closed"}
            open={editing}
            initial={myProfile}
            onOpenChange={setEditing}
            onSave={save}
          />
          <StatusDialog
            key={settingStatus ? "status-open" : "status-closed"}
            open={settingStatus}
            current={status}
            now={() => Date.now()}
            onOpenChange={setSettingStatus}
            onSave={(next) => save({ status: next })}
          />
        </>
      ) : null}
    </>
  );
}
