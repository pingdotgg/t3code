import {
  hireDateValue,
  isHttpsUrl,
  isSingleEmoji,
  localTime,
  statusExpiry,
  tenure,
  STATUS_CLEAR_AFTER,
  type StatusClearAfter,
} from "@t3tools/client-runtime/state/team-relay-people";
import type { TeamRelayBot } from "@t3tools/contracts/teamRelay";
import type {
  TeamRelayChatPerson,
  TeamRelayPresenceStatus,
} from "@t3tools/contracts/teamRelayChat";
import type {
  TeamRelayMyProfile,
  TeamRelayMyProfilePatch,
  TeamRelayPersonCard,
  TeamRelayPersonProfile,
  TeamRelayPersonRef,
  TeamRelayPersonStatus,
} from "@t3tools/contracts/teamRelayPeople";
import { T, Var, part, plural, useGT, useLocale } from "gt-react";
import {
  ChevronDownIcon,
  ClockIcon,
  CopyIcon,
  EllipsisVerticalIcon,
  MailIcon,
  PhoneIcon,
  PlusIcon,
  SmartphoneIcon,
  XIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { FormField } from "../ui/form-field";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { isFailedPicture, rememberFailedPicture, TeamRelayAvatar } from "./TeamRelayAvatar";

/**
 * What a profile card shows, without fetching anything: the popover, the Slack-style profile panel,
 * the bot card, and the edit and status dialogs for one's own profile. The data comes from
 * `TeamRelayProfile.tsx`; these stay pure so tests render them directly.
 */

function usePresenceLabel() {
  const gt = useGT();
  return (status: TeamRelayPresenceStatus) =>
    status === "online"
      ? gt({ context: "presence status" })`Active`
      : status === "away"
        ? gt({ context: "presence status" })`Away`
        : status === "dnd"
          ? gt`Do Not Disturb`
          : gt({ context: "presence status" })`Offline`;
}

const PRESENCE_DOT: Record<TeamRelayPresenceStatus, string> = {
  online: "bg-success",
  away: "bg-warning",
  dnd: "bg-destructive",
  offline: "border border-muted-foreground/70",
};

function PresenceLine({ presence }: { readonly presence: TeamRelayPresenceStatus }) {
  const label = usePresenceLabel();
  return (
    <span className="flex items-center gap-2 text-sm" data-profile-presence={presence}>
      <span aria-hidden className={`size-2.5 shrink-0 rounded-full ${PRESENCE_DOT[presence]}`} />
      {label(presence)}
    </span>
  );
}

function StatusLine({ status }: { readonly status: TeamRelayPersonStatus | null }) {
  if (!status) return null;
  return (
    <span className="flex min-w-0 items-center gap-2 text-sm" data-profile-status="">
      {status.emoji ? <span aria-hidden>{status.emoji}</span> : null}
      <span className="truncate">{status.text}</span>
      {status.dnd ? (
        <Badge variant="outline" size="sm">
          <T>Do Not Disturb</T>
        </Badge>
      ) : null}
    </span>
  );
}

function LocalTimeLine({
  timeZone,
  now,
}: {
  readonly timeZone: string | null;
  readonly now: number;
}) {
  const locale = useLocale();
  const time = localTime(timeZone, now, locale);
  if (time === null) return null;
  return (
    <span className="flex items-center gap-2 text-sm text-messaging-muted" data-profile-time="">
      <ClockIcon aria-hidden className="size-4" />
      <T>
        <Var>{time}</Var> local time
      </T>
    </span>
  );
}

/** The person's name as they go by, with their legal name kept for search and email. */
const shownName = (relay: TeamRelayChatPerson | undefined, card: TeamRelayPersonCard | undefined) =>
  card?.preferredName || card?.name || relay?.displayName || "";

export interface PersonCardViewProps {
  readonly pubkey: string;
  readonly people: ReadonlyArray<TeamRelayChatPerson>;
  readonly person: TeamRelayChatPerson | undefined;
  readonly card: TeamRelayPersonCard | undefined;
  readonly status: TeamRelayPersonStatus | null;
  readonly presence: TeamRelayPresenceStatus;
  readonly now: number;
  readonly me: boolean;
  readonly onMessage?: (() => void) | undefined;
  readonly onViewProfile?: (() => void) | undefined;
}

/** The small card on hover or click: who, what they do, whether they're around, and what next. */
export function PersonCardView(props: PersonCardViewProps) {
  const gt = useGT();
  const { card, person } = props;
  const name = shownName(person, card);
  return (
    <div className="grid gap-3" data-messaging-profile="">
      <div className="flex items-start gap-3">
        <TeamRelayAvatar
          pubkey={props.pubkey}
          people={props.people}
          size={72}
          presence={props.presence}
          picture={card?.avatarUrl}
          surface="elevated"
        />
        <div className="grid min-w-0 gap-0.5">
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
            <span className="truncate font-semibold text-base">{name}</span>
            {card?.pronouns ? (
              <span className="text-messaging-muted text-xs">{card.pronouns}</span>
            ) : null}
            {person?.bot ? (
              <Badge variant="outline" size="sm">
                <T context="noun, an AI bot">Bot</T>
              </Badge>
            ) : null}
          </span>
          {card?.title ? <span className="text-sm">{card.title}</span> : null}
          <PresenceLine presence={props.presence} />
        </div>
      </div>
      {props.status || card?.timeZone ? (
        <div className="grid gap-1.5">
          <StatusLine status={props.status} />
          <LocalTimeLine timeZone={card?.timeZone ?? null} now={props.now} />
        </div>
      ) : null}
      {(props.onMessage && !props.me) || props.onViewProfile ? (
        <div className="flex gap-2">
          {props.onMessage && !props.me ? (
            <Button className="flex-1" size="sm" variant="outline" onClick={props.onMessage}>
              {gt({ context: "verb, start a direct message" })`Message`}
            </Button>
          ) : null}
          {props.onViewProfile ? (
            <Button className="flex-1" size="sm" variant="outline" onClick={props.onViewProfile}>
              <T>View full profile</T>
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export interface BotCardViewProps {
  readonly pubkey: string;
  readonly people: ReadonlyArray<TeamRelayChatPerson>;
  readonly person: TeamRelayChatPerson | undefined;
  /** The relay's registry entry, when this person may see it. */
  readonly bot: TeamRelayBot | undefined;
  /** This person owns it. */
  readonly mine: boolean;
}

/** A bot's card: from the fork's bot registry, never TruSphere. */
export function BotCardView(props: BotCardViewProps) {
  return (
    <div className="flex items-start gap-3" data-messaging-profile="bot">
      <TeamRelayAvatar pubkey={props.pubkey} people={props.people} size={36} />
      <div className="grid min-w-0 gap-0.5">
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate font-semibold text-base">
            {props.bot?.name ?? props.person?.displayName ?? ""}
          </span>
          <Badge variant="outline" size="sm">
            <T context="noun, an AI bot">Bot</T>
          </Badge>
        </span>
        <span className="text-messaging-muted text-sm">
          {props.bot === undefined ? (
            <T>A bot in Ping</T>
          ) : props.mine ? (
            props.bot.kind === "team" ? (
              <T>Your team bot</T>
            ) : (
              <T>Your personal bot</T>
            )
          ) : props.bot.kind === "team" ? (
            <T>A team bot anyone can ask</T>
          ) : (
            <T>A teammate's personal bot</T>
          )}
        </span>
      </div>
    </div>
  );
}

function copy(value: string, done: string, failed: string) {
  void writeTextToClipboard(value).then(
    (copied) =>
      toastManager.add({ type: copied ? "success" : "error", title: copied ? done : failed }),
    () => toastManager.add({ type: "error", title: failed }),
  );
}

function ContactRow({
  icon,
  label,
  value,
  href,
}: {
  readonly icon: ReactNode;
  readonly label: string;
  readonly value: string;
  readonly href: string;
}) {
  const gt = useGT();
  return (
    <div className="flex items-center gap-3">
      <span
        aria-hidden
        className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted"
      >
        {icon}
      </span>
      <div className="grid min-w-0 flex-1">
        <span className="font-medium text-messaging-muted text-xs">{label}</span>
        <a href={href} className="truncate text-info-foreground text-sm hover:underline">
          {value}
        </a>
      </div>
      <Button
        size="icon-xs"
        variant="ghost-muted"
        aria-label={gt`Copy ${{ label }}`}
        onClick={() => copy(value, gt`Copied`, gt`Couldn't copy`)}
      >
        <CopyIcon />
      </Button>
    </div>
  );
}

function Section({
  title,
  onEdit,
  children,
}: {
  readonly title: ReactNode;
  readonly onEdit?: (() => void) | undefined;
  readonly children: ReactNode;
}) {
  return (
    <section className="grid gap-3 border-t px-6 py-5">
      <div className="flex items-center justify-between">
        <h3 className="font-semibold text-sm">{title}</h3>
        {onEdit ? (
          <Button size="xs" variant="link" onClick={onEdit}>
            <T context="verb, change profile details">Edit</T>
          </Button>
        ) : null}
      </div>
      {children}
    </section>
  );
}

function Detail({ label, children }: { readonly label: ReactNode; readonly children: ReactNode }) {
  return (
    <div className="grid gap-0.5 text-sm">
      <span className="font-medium text-messaging-muted text-xs">{label}</span>
      {children}
    </div>
  );
}

function PersonRefList({
  people,
  onOpen,
}: {
  readonly people: ReadonlyArray<TeamRelayPersonRef>;
  readonly onOpen: (pubkey: string) => void;
}) {
  return (
    <ul className="grid gap-1">
      {people.map((ref) => (
        <li key={`${ref.pubkey ?? ""}:${ref.name}:${ref.title ?? ""}`} className="text-sm">
          {ref.pubkey ? (
            <InlineButton touchTarget="padded" onClick={() => onOpen(ref.pubkey!)}>
              {ref.name}
            </InlineButton>
          ) : (
            <span className="font-medium">{ref.name}</span>
          )}
          {ref.title ? <span className="text-messaging-muted"> · {ref.title}</span> : null}
        </li>
      ))}
    </ul>
  );
}

function StartDate({ hireDate, now }: { readonly hireDate: string; readonly now: number }) {
  const gt = useGT();
  const locale = useLocale();
  const date = hireDateValue(hireDate);
  const since = tenure(hireDate, new Date(now));
  if (date === null) return null;
  const formatted = new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(date);
  const years = since?.years ?? 0;
  const months = since?.months ?? 0;
  const yearText =
    years === 0
      ? ""
      : gt`${plural(
          { count: years },
          { one: part`${{ count: years }} year`, other: part`${{ count: years }} years` },
        )}`;
  const monthText =
    months === 0
      ? ""
      : gt`${plural(
          { count: months },
          { one: part`${{ count: months }} month`, other: part`${{ count: months }} months` },
        )}`;
  const span = [yearText, monthText].filter((text) => text !== "").join(" ");
  const ago = since === null ? null : span === "" ? gt`this month` : gt`${{ span }} ago`;
  return (
    <span data-profile-start="">
      {formatted}
      {ago ? ` (${ago})` : null}
    </span>
  );
}

export type ProfileViewer = "self" | "coworker";

export interface ProfilePanelViewProps {
  readonly pubkey: string;
  readonly people: ReadonlyArray<TeamRelayChatPerson>;
  readonly person: TeamRelayChatPerson | undefined;
  /** The full profile when TruSphere answered, else the card, else nothing (relay-only). */
  readonly profile: TeamRelayPersonProfile | TeamRelayPersonCard | undefined;
  readonly status: TeamRelayPersonStatus | null;
  readonly presence: TeamRelayPresenceStatus;
  readonly now: number;
  /** Set on one's own profile; `viewer` then picks between editing and previewing. */
  readonly own?:
    | {
        readonly viewer: ProfileViewer;
        readonly showMobile: boolean;
        readonly onViewerChange: (viewer: ProfileViewer) => void;
        readonly onEdit: () => void;
        readonly onSetStatus: () => void;
      }
    | undefined;
  readonly onMessage?: (() => void) | undefined;
  readonly onOpenPerson: (pubkey: string) => void;
}

const isFullProfile = (
  profile: ProfilePanelViewProps["profile"],
): profile is TeamRelayPersonProfile => profile !== undefined && "managerChain" in profile;

/** The full profile, laid out like Slack's, plus what TruSphere knows about the org. */
export function ProfilePanelView(props: ProfilePanelViewProps) {
  const gt = useGT();
  const { profile, own } = props;
  const [failedPhoto, setFailedPhoto] = useState<string | null>(null);
  const photo = profile?.avatarUrl;
  const editing = own?.viewer === "self" ? own : undefined;
  const preview = own?.viewer === "coworker";
  const name = shownName(props.person, profile);
  const full = isFullProfile(profile) ? profile : undefined;
  const mobile = profile?.mobilePhone && (!preview || own?.showMobile) ? profile.mobilePhone : null;
  const links = (profile?.links ?? []).filter((link) => isHttpsUrl(link.url));
  const hasContact = Boolean(profile?.email || profile?.workPhone || mobile);
  const hasAbout = Boolean(
    profile?.hireDate || profile?.aboutMe || links.length > 0 || profile?.location,
  );
  return (
    <div className="grid" data-profile-panel="">
      {preview ? (
        <p className="bg-info/10 px-6 py-2 text-info-foreground text-sm" role="status">
          <T>This is how your profile looks to a coworker.</T>
        </p>
      ) : null}
      <div className="grid gap-3 px-6 pt-4 pb-5">
        {photo && failedPhoto !== photo && !isFailedPicture(photo) ? (
          <img
            src={photo}
            alt=""
            referrerPolicy="no-referrer"
            className="aspect-square w-full max-w-64 justify-self-center rounded-2xl bg-muted object-cover"
            onError={() => {
              rememberFailedPicture(photo);
              setFailedPhoto(photo);
            }}
          />
        ) : (
          <TeamRelayAvatar
            pubkey={props.pubkey}
            people={props.people}
            size={72}
            className="justify-self-center"
          />
        )}
        <div className="flex items-start justify-between gap-2">
          <div className="grid min-w-0 gap-0.5">
            <h2 className="font-bold text-2xl leading-tight">
              {name}
              {profile?.pronouns ? (
                <span className="ms-2 font-normal text-base text-messaging-muted">
                  {profile.pronouns}
                </span>
              ) : null}
            </h2>
            {profile?.title ? <span className="text-lg">{profile.title}</span> : null}
          </div>
          {editing && profile ? (
            <Button size="xs" variant="link" onClick={editing.onEdit}>
              <T context="verb, change profile details">Edit</T>
            </Button>
          ) : null}
        </div>
        {profile?.pronunciation ? (
          <span className="text-messaging-muted text-sm" data-profile-pronunciation="">
            {profile.pronunciation}
          </span>
        ) : editing && profile ? (
          <Button size="xs" variant="link" className="justify-self-start" onClick={editing.onEdit}>
            <PlusIcon />
            <T>Add name pronunciation</T>
          </Button>
        ) : null}
        <PresenceLine presence={props.presence} />
        <StatusLine status={props.status} />
        <LocalTimeLine timeZone={profile?.timeZone ?? null} now={props.now} />
        <div className="flex gap-2 pt-1">
          {editing && profile ? (
            <Button className="flex-1" variant="outline" onClick={editing.onSetStatus}>
              <T>Set a status</T>
            </Button>
          ) : props.onMessage && !own ? (
            <Button className="flex-1" variant="outline" onClick={props.onMessage}>
              {gt({ context: "verb, start a direct message" })`Message`}
            </Button>
          ) : null}
          {own && profile ? (
            <Menu>
              <MenuTrigger render={<Button className="flex-1" variant="outline" />}>
                <T>View as</T>
                <ChevronDownIcon />
              </MenuTrigger>
              <MenuPopup align="end">
                <MenuRadioGroup
                  value={own.viewer}
                  onValueChange={(value) => own.onViewerChange(value as ProfileViewer)}
                >
                  <MenuRadioItem value="self">
                    <T>Yourself</T>
                  </MenuRadioItem>
                  <MenuRadioItem value="coworker">
                    <T>A coworker</T>
                  </MenuRadioItem>
                </MenuRadioGroup>
              </MenuPopup>
            </Menu>
          ) : null}
          <Menu>
            <MenuTrigger
              render={<Button size="icon" variant="outline" aria-label={gt`More actions`} />}
            >
              <EllipsisVerticalIcon />
            </MenuTrigger>
            <MenuPopup align="end">
              {profile?.email ? (
                <MenuItem onClick={() => copy(profile.email!, gt`Copied`, gt`Couldn't copy`)}>
                  <T>Copy email address</T>
                </MenuItem>
              ) : null}
              <MenuItem onClick={() => copy(props.pubkey, gt`Copied`, gt`Couldn't copy`)}>
                <T>Copy Ping key</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
        </div>
      </div>
      {hasContact ? (
        <Section title={<T>Contact information</T>}>
          {profile?.email ? (
            <ContactRow
              icon={<MailIcon className="size-4" />}
              label={gt`Email address`}
              value={profile.email}
              href={`mailto:${profile.email}`}
            />
          ) : null}
          {profile?.workPhone ? (
            <ContactRow
              icon={<PhoneIcon className="size-4" />}
              label={gt`Work phone`}
              value={profile.workPhone}
              href={`tel:${profile.workPhone.replaceAll(/[^\d+]/g, "")}`}
            />
          ) : null}
          {mobile ? (
            <ContactRow
              icon={<SmartphoneIcon className="size-4" />}
              label={gt`Mobile phone`}
              value={mobile}
              href={`tel:${mobile.replaceAll(/[^\d+]/g, "")}`}
            />
          ) : null}
        </Section>
      ) : null}
      {hasAbout || editing ? (
        <Section title={<T>About me</T>} onEdit={editing && profile ? editing.onEdit : undefined}>
          {profile?.hireDate ? (
            <Detail label={<T>Start date</T>}>
              <StartDate hireDate={profile.hireDate} now={props.now} />
            </Detail>
          ) : null}
          {profile?.location ? (
            <Detail label={<T>Location</T>}>
              <span>{profile.location}</span>
            </Detail>
          ) : null}
          {profile?.aboutMe ? (
            <p className="whitespace-pre-wrap text-sm" data-profile-about="">
              {profile.aboutMe}
            </p>
          ) : null}
          {links.map((link) => (
            <Detail key={link.url} label={link.label}>
              <a
                href={link.url}
                target="_blank"
                rel="noreferrer noopener"
                className="truncate text-info-foreground hover:underline"
              >
                {link.url}
              </a>
            </Detail>
          ))}
        </Section>
      ) : null}
      {profile && (profile.department || profile.manager || full?.managerChain.length) ? (
        <Section title={<T>Organization</T>}>
          {(full?.departments.length ?? 0) > 0 || profile.department ? (
            <Detail label={<T>Department</T>}>
              <span>
                {(full?.departments.length ? full.departments : [profile.department!])
                  .map((department) => department.name)
                  .join(", ")}
              </span>
            </Detail>
          ) : null}
          {(full?.managerChain.length ?? 0) > 0 || profile.manager ? (
            <Detail label={<T>Reports to</T>}>
              <PersonRefList
                people={full?.managerChain.length ? full.managerChain : [profile.manager!]}
                onOpen={props.onOpenPerson}
              />
            </Detail>
          ) : null}
          {full && full.directReports.length > 0 ? (
            <Detail
              label={gt`${plural(
                { count: full.directReports.length },
                {
                  one: part`${{ count: full.directReports.length }} direct report`,
                  other: part`${{ count: full.directReports.length }} direct reports`,
                },
              )}`}
            >
              <PersonRefList people={full.directReports} onOpen={props.onOpenPerson} />
            </Detail>
          ) : !full && profile.directReportsCount > 0 ? (
            <Detail label={<T>Direct reports</T>}>
              <span>{profile.directReportsCount}</span>
            </Detail>
          ) : null}
        </Section>
      ) : null}
      {full?.work && !preview ? (
        <Section title={<T context="noun, the Work area of TruSphere">Work</T>}>
          <Detail label={<T>Assigned assets</T>}>
            <span data-profile-assets="">{full.work.assignedAssets}</span>
          </Detail>
          <Detail label={<T>Open tickets they requested</T>}>
            <span data-profile-tickets="">{full.work.openRequestedTickets}</span>
          </Detail>
        </Section>
      ) : null}
      {!profile ? (
        <p className="border-t px-6 py-5 text-messaging-muted text-sm" data-profile-relay-only="">
          <T>More about this person shows here when The Hub is connected to TruSphere.</T>
        </p>
      ) : null}
    </div>
  );
}

let nextLinkId = 0;
const linkRow = (link: { readonly label: string; readonly url: string }) => ({
  id: nextLinkId++,
  label: link.label,
  url: link.url,
});

/** One's own editable fields. `onSave` gets only what changed and resolves true once saved. */
export function ProfileEditDialog({
  open,
  initial,
  onOpenChange,
  onSave,
}: {
  readonly open: boolean;
  readonly initial: TeamRelayMyProfile;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSave: (patch: TeamRelayMyProfilePatch) => Promise<boolean>;
}) {
  const gt = useGT();
  const [pronouns, setPronouns] = useState(initial.pronouns ?? "");
  const [pronunciation, setPronunciation] = useState(initial.pronunciation ?? "");
  const [aboutMe, setAboutMe] = useState(initial.aboutMe ?? "");
  const [timeZone, setTimeZone] = useState(initial.timeZone ?? "");
  const [showMobile, setShowMobile] = useState(initial.showMobile);
  const [links, setLinks] = useState(() =>
    (initial.links.length > 0 ? initial.links : [{ label: "", url: "" }]).map(linkRow),
  );
  const [saving, setSaving] = useState(false);
  const filled = links.filter((link) => link.label.trim() !== "" || link.url.trim() !== "");
  const badLink = filled.find((link) => link.label.trim() === "" || !isHttpsUrl(link.url.trim()));
  const zoneValid = timeZone.trim() === "" || localTime(timeZone.trim(), 0) !== null;
  const text = (value: string) => (value.trim() === "" ? null : value.trim());

  const save = async () => {
    const next = {
      pronouns: text(pronouns),
      pronunciation: text(pronunciation),
      aboutMe: text(aboutMe),
      timeZone: text(timeZone),
      showMobile,
      links: filled.map((link) => ({ label: link.label.trim(), url: link.url.trim() })),
    };
    const patch: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(next))
      if (JSON.stringify(value) !== JSON.stringify(initial[key as keyof typeof next]))
        patch[key] = value;
    if (Object.keys(patch).length === 0) return onOpenChange(false);
    setSaving(true);
    const saved = await onSave(patch as TeamRelayMyProfilePatch);
    setSaving(false);
    if (saved) onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Edit your profile</T>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-4">
            <FormField label={<T>Pronouns</T>}>
              {(control) => (
                <Input
                  {...control}
                  value={pronouns}
                  maxLength={40}
                  placeholder={gt`e.g. she/her`}
                  onChange={(event) => setPronouns(event.target.value)}
                />
              )}
            </FormField>
            <FormField label={<T>Name pronunciation</T>}>
              {(control) => (
                <Input
                  {...control}
                  value={pronunciation}
                  maxLength={100}
                  placeholder={gt`e.g. BRAY-den`}
                  onChange={(event) => setPronunciation(event.target.value)}
                />
              )}
            </FormField>
            <FormField label={<T>About me</T>}>
              {(control) => (
                <Textarea
                  {...control}
                  value={aboutMe}
                  maxLength={500}
                  onChange={(event) => setAboutMe(event.target.value)}
                />
              )}
            </FormField>
            <FormField
              label={<T>Time zone</T>}
              error={zoneValid ? undefined : gt`Use a time zone name like America/Detroit.`}
              description={
                <Button
                  size="xs"
                  variant="link"
                  onClick={() => setTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone)}
                >
                  <T>Use this device's time zone</T>
                </Button>
              }
            >
              {(control) => (
                <Input
                  {...control}
                  value={timeZone}
                  maxLength={64}
                  onChange={(event) => setTimeZone(event.target.value)}
                />
              )}
            </FormField>
            <div className="grid gap-2">
              <span className="font-medium text-sm">
                <T>Links</T>
              </span>
              {links.map((link) => (
                <div key={link.id} className="flex gap-2">
                  <Input
                    aria-label={gt`Link label`}
                    className="w-36"
                    value={link.label}
                    maxLength={40}
                    placeholder={gt`Zoom`}
                    onChange={(event) =>
                      setLinks(
                        links.map((l) =>
                          l.id === link.id ? { ...l, label: event.target.value } : l,
                        ),
                      )
                    }
                  />
                  <Input
                    aria-label={gt`Link address`}
                    className="flex-1"
                    value={link.url}
                    maxLength={500}
                    placeholder="https://"
                    onChange={(event) =>
                      setLinks(
                        links.map((l) =>
                          l.id === link.id ? { ...l, url: event.target.value } : l,
                        ),
                      )
                    }
                  />
                  <Button
                    size="icon"
                    variant="ghost-muted"
                    aria-label={gt`Remove link`}
                    onClick={() => setLinks(links.filter((l) => l.id !== link.id))}
                  >
                    <XIcon />
                  </Button>
                </div>
              ))}
              {badLink ? (
                <p role="alert" className="text-2xs text-destructive-foreground">
                  <T>Each link needs a label and an https address.</T>
                </p>
              ) : null}
              {links.length < 5 ? (
                <Button
                  size="xs"
                  variant="link"
                  className="justify-self-start"
                  onClick={() => setLinks([...links, linkRow({ label: "", url: "" })])}
                >
                  <PlusIcon />
                  <T>Add a link</T>
                </Button>
              ) : null}
            </div>
            <label className="flex items-center justify-between gap-3 text-sm">
              <span className="grid">
                <T>Show my mobile number</T>
                <span className="text-2xs text-muted-foreground">
                  <T>Coworkers see it on your profile. Off by default.</T>
                </span>
              </span>
              <Switch checked={showMobile} onCheckedChange={setShowMobile} />
            </label>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            <T>Cancel</T>
          </Button>
          <Button
            disabled={saving || badLink !== undefined || !zoneValid}
            onClick={() => void save()}
          >
            <T>Save</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

const STATUS_PRESETS = [
  { emoji: "🗓️", clear: "1h" },
  { emoji: "🚌", clear: "30m" },
  { emoji: "🤒", clear: "today" },
  { emoji: "🌴", clear: "never" },
  { emoji: "🏡", clear: "today" },
] as const satisfies ReadonlyArray<{ emoji: string; clear: StatusClearAfter }>;

function usePresetLabels() {
  const gt = useGT();
  return [
    gt({ context: "status preset" })`In a meeting`,
    gt({ context: "status preset" })`Commuting`,
    gt({ context: "status preset" })`Out sick`,
    gt({ context: "status preset" })`Vacationing`,
    gt({ context: "status preset" })`Working remotely`,
  ];
}

function useClearAfterLabels(): Record<StatusClearAfter, string> {
  const gt = useGT();
  return {
    "30m": gt`30 minutes`,
    "1h": gt`1 hour`,
    "4h": gt`4 hours`,
    today: gt`Today`,
    week: gt`This week`,
    never: gt`Don't clear`,
  };
}

/** Sets or clears one's custom status; `onSave` resolves true once TruSphere has it. */
export function StatusDialog({
  open,
  current,
  now,
  onOpenChange,
  onSave,
}: {
  readonly open: boolean;
  readonly current: TeamRelayPersonStatus | null;
  /** Read when saving, so clear-after counts from the moment of saving. */
  readonly now: () => number;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSave: (status: TeamRelayPersonStatus | null) => Promise<boolean>;
}) {
  const gt = useGT();
  const presetLabels = usePresetLabels();
  const clearLabels = useClearAfterLabels();
  const [emoji, setEmoji] = useState(current?.emoji ?? "");
  const [text, setText] = useState(current?.text ?? "");
  const [clearAfter, setClearAfter] = useState<StatusClearAfter>(current ? "never" : "today");
  const [dnd, setDnd] = useState(current?.dnd ?? false);
  const [saving, setSaving] = useState(false);
  const emojiValid = emoji.trim() === "" || isSingleEmoji(emoji.trim());
  const empty = text.trim() === "" && emoji.trim() === "";

  const finish = async (status: TeamRelayPersonStatus | null) => {
    setSaving(true);
    const saved = await onSave(status);
    setSaving(false);
    if (saved) onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>Set a status</T>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-4">
            <div className="flex gap-2">
              <Input
                aria-label={gt`Status emoji`}
                aria-invalid={emojiValid ? undefined : true}
                className="w-16 text-center"
                value={emoji}
                placeholder="🙂"
                maxLength={16}
                onChange={(event) => setEmoji(event.target.value)}
              />
              <Input
                aria-label={gt`What's your status?`}
                className="flex-1"
                value={text}
                maxLength={100}
                placeholder={gt`What's your status?`}
                onChange={(event) => setText(event.target.value)}
              />
            </div>
            {emojiValid ? null : (
              <p role="alert" className="text-2xs text-destructive-foreground">
                <T>Use a single emoji.</T>
              </p>
            )}
            <div className="grid gap-1" data-status-presets="">
              {STATUS_PRESETS.map((preset, index) => (
                <Button
                  key={preset.emoji}
                  variant="ghost"
                  className="justify-start"
                  onClick={() => {
                    setEmoji(preset.emoji);
                    setText(presetLabels[index]!);
                    setClearAfter(preset.clear);
                  }}
                >
                  <span aria-hidden>{preset.emoji}</span>
                  {presetLabels[index]}
                  <span className="ms-auto text-muted-foreground text-xs">
                    {clearLabels[preset.clear]}
                  </span>
                </Button>
              ))}
            </div>
            <FormField label={<T>Clear after</T>}>
              {(control) => (
                <Select
                  value={clearAfter}
                  onValueChange={(value) =>
                    value !== null && setClearAfter(value as StatusClearAfter)
                  }
                >
                  <SelectTrigger id={control.id} aria-describedby={control["aria-describedby"]}>
                    <SelectValue>{clearLabels[clearAfter]}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {STATUS_CLEAR_AFTER.map((choice) => (
                      <SelectItem key={choice} value={choice}>
                        {clearLabels[choice]}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              )}
            </FormField>
            <label className="flex items-center justify-between gap-3 text-sm">
              <span className="grid">
                <T>Show as Do Not Disturb</T>
                <span className="text-2xs text-muted-foreground">
                  <T>
                    Coworkers see you'd rather not be interrupted, and Ping doesn't notify you,
                    while this status lasts.
                  </T>
                </span>
              </span>
              <Switch checked={dnd} onCheckedChange={setDnd} />
            </label>
          </div>
        </DialogPanel>
        <DialogFooter>
          {current ? (
            <Button variant="outline" disabled={saving} onClick={() => void finish(null)}>
              <T>Clear status</T>
            </Button>
          ) : null}
          <Button
            disabled={saving || empty || !emojiValid}
            onClick={() =>
              void finish({
                emoji: emoji.trim() === "" ? null : emoji.trim(),
                text: text.trim(),
                expiresAt: statusExpiry(clearAfter, new Date(now())),
                dnd,
              })
            }
          >
            <T>Save</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
