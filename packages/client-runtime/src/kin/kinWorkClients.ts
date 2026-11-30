// @effect-diagnostics globalDate:off - Pure view helpers format host ISO times for React render, outside an Effect runtime.
import { KIN_MARKETING, type KinCampaignResultId } from "./kinMarketing.ts";
import { KIN_CHECK_CONNECTION } from "./kinAnswers.ts";
import { KIN_BILL_TO } from "./kinBillTo.ts";
import {
  KIN_CAMPAIGN_SOURCE,
  KIN_TEXT_LOCALE,
  kinOwnerLevel,
  formatKinWhen,
} from "@t3tools/contracts";
import type {
  KinAccessMeResult,
  KinClientTouch,
  KinRecord,
  KinContact,
  KinContactListInput,
  KinDealsInput,
  KinMoney,
  KinOrgId,
  KinPartiesInput,
  KinPerson,
  KinPersonId,
  KinPartyPage,
  KinPartyRow,
  KinProjectHealth,
  KinProjectPage,
  KinProjectRow,
  KinProjectState,
  KinProjectsInput,
  KinRecordKey,
  KinShell,
  KinTouchLogInput,
  KinWorkHistoryItem,
  KinWorkPrincipal,
} from "@t3tools/contracts";

import { kinLinkToOpen } from "./kinChatFeed.ts";
import { kinMoneyText, kinRecordName, kinTotalsText } from "./kinLists.ts";
import { kinContractLine, kinPromiseOf, type KinPromiseView } from "./kinPromises.ts";
import { formatKinTime, type KinAvatarView } from "./kinScreenState.ts";
import { KIN_SCOPE_ALL, kinNothingShown, type KinViewerScope } from "./kinViewerScope.ts";
import {
  kinWorkAllDay,
  kinWorkAvatar,
  kinWorkPrincipalKey,
  kinWorkChangeText,
  kinWorkDueDays,
  kinWorkDueText,
  kinWorkName,
  kinWorkPrivacy,
  kinWorkRow,
  type KinWorkDraft,
  type KinWorkNames,
  type KinWorkPrivacy,
  type KinWorkRef,
  type KinWorkRowView,
} from "./kinWork.ts";
import { kinCount } from "./kinCount.ts";
import { kinSectionNamed, kinSectionOn } from "./kinShell.ts";
import { Atom } from "effect/reactivity";

const DAY_MS = 24 * 60 * 60 * 1000;

export const KIN_PROJECT_LEAD = {
  title: "Project lead",
  change: "Change",
  choose: "Choose the project lead",
  detail:
    "The lead and their agent run this project without asking: its tasks, milestones, docs, the client's contacts, and draft quotes and invoices. Issuing, payments and anything sent out stay with the owner and co-owners.",
  save: "Make lead",
  /** Under whoever leads it now, in the lead picker. */
  leads: "Leads it",
  failed: "The lead didn't change.",
  /** The phone's sheet: nothing changes until this is tapped. */
  pick: "Pick who leads it, then Make lead.",
} as const;

/** Who is on a project: they see its tasks, milestones and docs. */
export const KIN_PROJECT_PEOPLE = {
  add: "Add people",
  choose: "Who's on this project",
  detail:
    "People on a project see its tasks, milestones and docs, and are told they were added. Taken off, its tasks leave their list at once.",
  privateDetail:
    "People on a private project see its tasks and milestones, not its page or docs, and are told they were added. Taken off, its tasks leave their list at once.",
  agents: "Agents",
  people: "People",
  nobodyLeft: "Everyone is already on it.",
  save: "Add",
  remove: (name: string) => `Take ${name} off`,
  failed: "Who's on it didn't change.",
  none: "Nobody else is on it yet.",
  /** The add sheet's button, naming how many it puts on. */
  addCount: (count: number) => `Add ${count}`,
  removeAsk: (name: string) => `Take ${name} off this project?`,
  removeDetail: "They stop seeing it, and its tasks leave their list at once.",
  cancel: "Cancel",
  morePeople: (count: number) => `Show ${count} more ${count === 1 ? "person" : "people"}`,
  fewerPeople: "Show fewer",
  /** New project's People with nobody picked: its maker leads it. */
  justYou: "Just you",
} as const;

/**
 * Who could still be put on a project: teammates and agents at work, not already on it, by name.
 * The lead is on it by leading it.
 */
export function kinProjectPeopleChoices(input: {
  readonly people: ReadonlyArray<KinPerson> | null;
  readonly names: Pick<KinWorkNames, "agents" | "retired">;
  /** The project's People rows; someone listed only for a task they hold isn't on it. */
  readonly on: ReadonlyArray<{ readonly who: KinWorkPrincipal; readonly onIt: boolean }>;
}): ReadonlyArray<{
  readonly who: KinWorkPrincipal;
  readonly key: string;
  readonly name: string;
  readonly agent: boolean;
}> {
  const taken = new Set(
    input.on.filter((row) => row.onIt).map((row) => kinWorkPrincipalKey(row.who)),
  );
  const people = (input.people ?? []).map((person) => ({
    who: { _tag: "person", personId: person.personId } as const,
    name: person.displayName,
  }));
  const agents = [...input.names.agents]
    .filter(([agentId]) => input.names.retired?.has(agentId) !== true)
    .map(([agentId, name]) => ({ who: { _tag: "agent", agentId } as KinWorkPrincipal, name }));
  return [...people, ...agents]
    .map((one) => ({ ...one, key: kinWorkPrincipalKey(one.who), agent: one.who._tag === "agent" }))
    .filter((one) => !taken.has(one.key))
    .sort((a, b) => Number(a.agent) - Number(b.agent) || a.name.localeCompare(b.name));
}

/** A teammate's projects on their sheet, and the ones they could be put on. */
export const KIN_TEAMMATE_PROJECTS = {
  title: "Projects",
  none: "Not on any project yet. They see its tasks once they're on one.",
  lead: "Lead",
  on: "On it",
  add: "Add to a project",
  leadHint: "A project's lead is set on its page.",
  remove: (project: string) => `Take them off ${project}`,
} as const;

export function kinTeammateProjects(
  personId: KinPersonId,
  theirs: ReadonlyArray<KinProjectRow>,
  open: ReadonlyArray<KinProjectRow>,
) {
  const on = new Set(theirs.map((row) => row.key));
  return {
    rows: theirs.map((row) => {
      const leads = row.owner._tag === "person" && row.owner.personId === personId;
      return {
        key: row.key,
        title: row.name,
        line: leads ? KIN_TEAMMATE_PROJECTS.lead : KIN_TEAMMATE_PROJECTS.on,
        /** On it by name: the lead stays on it by leading it. */
        removable: !leads,
      };
    }),
    addable: open
      .filter((row) => !on.has(row.key))
      .map((row) => ({ key: row.key, title: row.name })),
  };
}

/** Everyone who can lead a project, by name. */
export const kinProjectLeadChoices = (people: ReadonlyArray<KinPerson> | null) =>
  (people ?? [])
    .map((person) => ({ personId: person.personId, name: person.displayName }))
    .sort((a, b) => a.name.localeCompare(b.name));

export const KIN_CLIENTS = {
  title: "Clients",
  tax: "Tax details",
  noTax: "No GSTIN or state yet. Invoices need one to work out GST.",
  accountsForTax: "Accounts for the tax themselves: invoices carry no tax.",
  all: "All clients",
  search: "Search clients",
  /** A client the search found through one of its contacts. */
  foundContact: (name: string) => `Contact: ${name}`,
  add: "New client",
  loadFailed: "Couldn't load your clients",
  weOwe: "To do for them",
  theyOwe: "Waiting on them",
  addWeOwe: "Add a task for them",
  addTheyOwe: "Add something we're waiting on",
  nothingOwed: "Nothing to do for them right now.",
  nothingOwing: "Nothing waiting on them right now.",
  contacts: "Contacts",
  addContact: "Add contact",
  noContacts: "No one yet. Add who you deal with there.",
  /** For someone who can't add contacts. */
  noContactsYet: "No contacts yet.",
  contactsWho: (lookedAfter: string, vendor: boolean) =>
    vendor
      ? `${lookedAfter} looks after this one, and adds and changes its contacts.`
      : `${lookedAfter}, who looks after this one, and anyone with an open deal here add and change its contacts.`,
  projects: "Projects",
  /** A client page's last contact or project row, past the first few. */
  allContacts: (total: number) => `All ${kinCount(total, "contact")}`,
  allProjects: (total: number) => `All ${kinCount(total, "project")}`,
  noProjects: "No projects for them yet.",
  terms: "Terms",
  noTerms: "No terms noted.",
  termsPrivate: "Always private. Only you see the terms.",
  detailsPrivate: "Only teammates with Clients see emails and phone numbers. Others see names.",
  notes: "Notes",
  noNotes: "No notes.",
  recentContact: "Recent contact",
  logContact: "Log contact",
  noneLogged: "None logged",
  noTouches: "Nothing logged yet. Log a call, meeting or email here, or tell an agent about it.",
  touchNote: "What happened",
  touchWhen: "When",
  touchKind: "How",
  touchSave: "Log it",
  touchRemove: "Remove",
  touchRemoveTitle: "Remove this logged contact?",
  details: "Details",
  detailsSummary: "Address, tax, terms and notes",
  touchFailed: "Couldn't log that.",
  history: "History",
  noHistory: "Nothing has happened yet.",
  earlier: "Show earlier",
  edit: "Edit",
  close: "Close client",
  closeAsk: (name: string) => `Close ${name}?`,
  closeDetail: "Its to-dos and what needs attention leave its page. You can reopen it from More.",
  reopen: "Reopen",
  active: "Active",
  closed: "Closed",
  privateLabel: "Keep private",
  /** The switch is on while the team sees it: off is what Keep private was. */
  visibleLabel: "Visible to the team",
  privateOn: "Private. Only the owner and co-owners see this client, its projects and what's owed.",
  privateOff: "Your team will be able to see this client. Terms and contact details stay private.",
  kindProspect: "Prospect",
  kindClient: "Client",
  kindVendor: "Vendor",
  addProspect: "Add a prospect",
  show: "Show",
  lookedAfterBy: "Looked after by",
  lookedAfterMe: "Looked after by me",
  anyone: "Anyone",
  me: "Me",
  someone: "Someone…",
  order: "Within each: late first, then no next step, then by name.",
  nextStep: "Next step",
  noNextStep: "No next step",
  addNextStep: "Add one",
  nextStepTitle: "Next step",
  nextStepPlaceholder: "What happens next, if anything",
  nextStepWhen: "Due",
  cameFrom: "Came from",
  tags: "Tags",
  makeClient: "Make it a client",
  makeProspect: "Make it a prospect again",
  credit: "Credit",
  creditFrom: (amount: string, day: string) => `${amount} from ${day}`,
};

const andList = (names: ReadonlyArray<string>) =>
  names.length <= 1
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;

/**
 * The line under a client's Keep private switch. Turned on, before it is saved, it names who
 * stops seeing the client, from the host's `privateHides`.
 */
export function kinClientPrivateNote(input: {
  readonly private: boolean;
  readonly wasPrivate: boolean;
  readonly hides: ReadonlyArray<string> | undefined;
}): string {
  if (!input.private) return KIN_CLIENTS.privateOff;
  if (input.wasPrivate || input.hides === undefined) return KIN_CLIENTS.privateOn;
  return input.hides.length === 0
    ? "Nobody else sees this client now, so nobody loses it."
    : `${andList(input.hides)} will no longer see this client.`;
}

export const KIN_CLIENTS_SHOW = [
  { id: "open", label: "All open" },
  { id: "prospects", label: "Prospects" },
  { id: "clients", label: "Clients" },
  { id: "vendors", label: "Vendors" },
  { id: "closed", label: "Closed" },
] as const;
export type KinClientsShow = (typeof KIN_CLIENTS_SHOW)[number]["id"];
/** Someone who reads names only (`kinSeesClients` false) gets no choice that depends on kind. */
export const kinClientsShowChoices = (seesClients: boolean) =>
  seesClients
    ? KIN_CLIENTS_SHOW
    : KIN_CLIENTS_SHOW.filter((one) => one.id === "open" || one.id === "closed");

export const KIN_CLIENT_GONE = {
  title: "This client isn't here any more",
  detail: "Open Clients to see who there is now.",
};
/** The host keeps this client from the viewer: a refusal, never a connection problem. */
export const KIN_CLIENT_REFUSED = {
  title: "This client isn't yours to see",
  detail: "The owner or a co-owner decides who sees Clients.",
};

export const KIN_CLIENT_FAILED = {
  title: "Couldn't load this client",
  detail: KIN_CHECK_CONNECTION,
};

export const KIN_PROJECTS = {
  title: "Projects",
  all: "All projects",
  search: "Search projects",
  add: "New project",
  loadFailed: "Couldn't load your projects",
  blocked: "Blocked",
  allWaiting: (total: number) => `All ${total} waiting`,
  nextDue: "Next due",
  pullRequests: "Open pull requests",
  changed: "This week",
  nothingChanged: "Nothing changed this week.",
  tasks: "Tasks",
  addTask: "Add task",
  repos: "Repos",
  notes: "Notes",
  edit: "Edit",
  done: "Mark done",
  drop: "Drop project",
  reopen: "Reopen",
  noTarget: "No target date",
  privateLabel: "Keep private",
  privateOn:
    "Private. Only you can open this project and its docs. People on it still see its tasks.",
  privateOff: "Your team will be able to see this project.",
  milestones: "Milestones",
  addMilestone: "Add milestone",
  /** Only to someone who can add one: the owner, a co-owner, the project's lead. */
  noMilestonesAdd: "No milestones yet. Add one, or ask an agent to plan it.",
  noMilestones: "No milestones yet.",
  people: "People",
  meetings: "Meetings",
  specChanged: "Spec changed",
  money: "Money",
  seeAllMoney: "See all in Money",
  details: "Details",
  count: (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`,
  /** "Tasks · 33 open": the page's task section. */
  tasksOpen: (open: number) => `Tasks · ${open} open`,
  allOpenTasks: (open: number) => `All ${open} open ${open === 1 ? "task" : "tasks"}`,
  doneAndDropped: (count: number) => `${count} done and dropped`,
  addATask: "Add a task",
  noTasks: "No tasks yet",
  addFirstTask: "Add the first task",
  /** The one fold the rest of the page sits behind, and what it holds. */
  more: "More",
  moreHint: "Milestones, note for every task, history, details",
  code: "Code",
  codeHint: "Where this project's code is kept",
  nextMilestone: "Next",
  milestone: "Milestone",
  milestoneHint: "To put a task under a milestone, open the task.",
  nothingOwed: "nothing owed now",
  pinLine: "Pick a chat; it stays at the top there",
};

export const KIN_PROJECT_GONE = {
  title: "This project isn't here any more",
  detail: "Open Projects to see what there is now.",
};
export const KIN_PROJECT_REFUSED = {
  title: "This project isn't yours to see",
  detail: "Projects show for the people on them, and for the owner and co-owners.",
};

export const KIN_PROJECT_FAILED = {
  title: "Couldn't load this project",
  detail: KIN_CHECK_CONNECTION,
};

/** What a server from before clients and projects is told, instead of an error. */
export const KIN_CLIENTS_OLDER_HOST = {
  title: "Your server needs an update",
  detail: "Clients and projects come with the next version. Tasks work as before.",
};

// Contact

export const KIN_TOUCH_KINDS = [
  { id: "call", label: "Call" },
  { id: "meeting", label: "Meeting" },
  { id: "email", label: "Email" },
  { id: "message", label: "Message" },
  { id: "other", label: "Other" },
] as const;

const TOUCH_TITLES: Record<KinClientTouch["kind"], string> = {
  call: "Call",
  meeting: "Meeting",
  email: "Email",
  message: "Message",
  other: "Contact",
  invoice: "Invoice issued",
  quote: "Quote sent",
  payment: "Payment received",
};

const daysBetween = (at: string, now: Date) =>
  Math.max(0, Math.floor((now.getTime() - new Date(at).getTime()) / DAY_MS));

/**
 * A client page's one line on contact, counted as the pulse counts it: the last one, when and what
 * it was ("Last contact 1 Oct, 46 days ago: Invoice: INV-3"), or none since they were added. Null
 * from a host before contact logs.
 */
export function kinClientContactLine(
  party: Pick<KinPartyPage["party"], "lastContactAt" | "createdAt">,
  latest: KinTouchView | undefined,
  now: Date,
): string | null {
  const at = party.lastContactAt;
  if (at === undefined) return null;
  const days = daysBetween(at ?? party.createdAt, now);
  const ago = days === 0 ? "" : `, ${kinCount(days, "day")} ago`;
  if (at === null)
    return `No contact logged since they were added ${formatKinTime(new Date(party.createdAt), now)}${ago}`;
  return `Last contact ${formatKinTime(new Date(at), now)}${ago}${latest === undefined ? "" : `: ${latest.title}`}`;
}

/**
 * "Last contact 3 days ago", or "No logged contact for 52 days" once a week has passed. Null
 * from a host before contact logs. Only what was logged counts, so it never says "no contact".
 */
export function kinLastContactLine(lastAt: string | null | undefined, now: Date): string | null {
  if (lastAt === undefined) return null;
  if (lastAt === null) return "No logged contact yet";
  const days = daysBetween(lastAt, now);
  if (days >= 7) return `No logged contact for ${days} days`;
  return days === 0
    ? "Last contact today"
    : days === 1
      ? "Last contact yesterday"
      : `Last contact ${days} days ago`;
}

/** The device's own day, as a date field holds it. */
export const kinLocalDay = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

/** When a touch logged for `day` happened: now for today, else midday that day, never ahead. */
export function kinTouchAt(day: string, now: Date): string | undefined {
  if (day === "" || day >= kinLocalDay(now)) return undefined;
  const [year, month, date] = day.split("-").map(Number);
  return new Date(year!, month! - 1, date!, 12).toISOString();
}

const NEXT_STEP_MAX = 280;

/**
 * The follow-up Log contact leaves, as the host takes it: a task we owe them, due all day on the
 * day picked. Nothing for an empty title; a day alone leaves none.
 */
export function kinTouchNext(
  title: string,
  day: string,
): KinTouchLogInput["next"] | { readonly problem: string } | undefined {
  const text = title.trim();
  if (text === "") return undefined;
  if (text.length > NEXT_STEP_MAX)
    return { problem: `Keep the next step under ${NEXT_STEP_MAX} characters.` };
  return { title: text, ...(day === "" ? {} : { dueAt: day, dueAllDay: true }) };
}

export interface KinTouchView {
  readonly id: string;
  /** "Call · Asha" (who on our side), "Invoice issued: INV-3". */
  readonly title: string;
  readonly note: string | null;
  readonly when: string;
  /** Logged by a person or an agent; what Kin read from its own records can't be removed. */
  readonly removable: boolean;
}

function kinTouchView(touch: KinClientTouch, now: Date): KinTouchView {
  const base = TOUCH_TITLES[touch.kind];
  const note = touch.note.trim();
  return {
    id: touch.id,
    title: touch.logged
      ? `${base}${touch.who === null ? "" : ` · ${touch.who}`}`
      : `${base}${touch.record === null ? "" : `: ${kinRecordName(touch.record.key, touch.number)}`}`,
    note: touch.logged ? (note === "" ? null : note) : (touch.record?.title ?? null),
    when: formatKinTime(new Date(touch.at), now),
    removable: touch.logged,
  };
}

// Clients

/** What the clients list shows: which of them, who looks after them, optionally matching words. */
export interface KinClientsFilter {
  readonly show: KinClientsShow;
  readonly lookedAfter: "anyone" | KinWorkPrincipal;
  readonly text: string;
  /** A stored source, such as `campaign:P-3`; absent for anywhere. */
  readonly cameFrom?: string | null;
  /** A tag on them or one of their contacts; absent for any. */
  readonly tag?: string | null;
}

export const KIN_CLIENTS_DEFAULT_FILTER: KinClientsFilter = {
  show: "open",
  lookedAfter: "anyone",
  text: "",
};

/** Who sees every client's row: the owner level, and a teammate with the Clients switch on. */
export const kinSeesClients = (
  me: Pick<KinAccessMeResult, "access" | "places"> | null | undefined,
): boolean => me != null && (kinOwnerLevel(me.access) || me.places?.clients === true);

/** A teammate with Clients on starts on their own; the owner level starts on everyone's. */
export function kinClientsStartFilter(
  me: Pick<KinAccessMeResult, "access" | "places" | "personId"> | null | undefined,
): KinClientsFilter {
  if (me == null || kinOwnerLevel(me.access) || me.places?.clients !== true)
    return KIN_CLIENTS_DEFAULT_FILTER;
  return {
    ...KIN_CLIENTS_DEFAULT_FILTER,
    lookedAfter: { _tag: "person", personId: me.personId },
  };
}

/**
 * The clients a person last chose to show (which, whose, came from, tag), kept on this device
 * while the app stays open, so a trip elsewhere doesn't put the list back where it starts. Keyed
 * by `kinClientsChosenKey`: someone else signing in on the same device starts on their own.
 */
export const kinClientsChosenAtom = Atom.family((_viewer: string) =>
  Atom.make<Omit<KinClientsFilter, "text"> | null>(null).pipe(Atom.keepAlive),
);
export const kinClientsChosenKey = (environmentId: string, me: string | null) =>
  `${environmentId}\u0000${me ?? ""}`;

// Mine / Everyone

/** Which part of a list shows: the viewer's own, or all of the list they already get. */
export type KinMineSide = "mine" | "everyone";

export const KIN_MINE = {
  mine: "Mine",
  everyone: "Everyone",
} as const;

/** The clients and projects the viewer looks after or is on, by key, for what sits on them. */
export interface KinMineHeld {
  readonly me: KinPersonId | null;
  readonly clients: ReadonlySet<string>;
  readonly projects: ReadonlySet<string>;
}

/**
 * The one rule for Clients, Deals and Docs: mine is what I look after or keep, or what sits on a
 * client or project of mine. The host applies its first part to clients and deals (`owner`).
 */
export function kinIsMine(
  row: {
    readonly owner: KinWorkPrincipal;
    readonly party?: { readonly key: string } | null | undefined;
    readonly project?: { readonly key: string } | null | undefined;
  },
  held: KinMineHeld,
): boolean {
  if (held.me === null) return false;
  if (row.owner._tag === "person" && row.owner.personId === held.me) return true;
  return (
    (row.party != null && held.clients.has(row.party.key)) ||
    (row.project != null && held.projects.has(row.project.key))
  );
}

/** Who a list's Mine asks the host for; null until the host has said who the viewer is. */
export const kinMineOwner = (me: KinPersonId | null): KinWorkPrincipal | null =>
  me === null ? null : { _tag: "person", personId: me };

/**
 * The side a list opens on: the side the person last chose, even an empty Mine. Unchosen, Everyone
 * when Mine has nothing (so nobody lands on an empty Mine above a full company), else Mine; null
 * while Mine's count is unread.
 */
export function kinMineOpens(
  remembered: KinMineSide | null,
  mine: KinMineCount | null,
): KinMineSide | null {
  if (remembered !== null) return remembered;
  if (mine === null) return null;
  return mine.n > 0 ? "mine" : "everyone";
}

/** A side's count; `atLeast` when the list holds only part of what the host has. */
export interface KinMineCount {
  readonly n: number;
  readonly atLeast?: boolean;
}

const mineLabel = (label: string, count: KinMineCount | null) =>
  count === null ? label : `${label} · ${count.n}${count.atLeast === true ? "+" : ""}`;

/** The switch's two sides, each with its count once read, so nothing reads as gone. */
export function kinMineChoices(counts: {
  readonly mine: KinMineCount | null;
  readonly everyone: KinMineCount | null;
}): ReadonlyArray<{ readonly value: KinMineSide; readonly label: string }> {
  return [
    { value: "mine", label: mineLabel(KIN_MINE.mine, counts.mine) },
    { value: "everyone", label: mineLabel(KIN_MINE.everyone, counts.everyone) },
  ];
}

/** The clients filter's side: Anyone is Everyone, the viewer is Mine; anyone else is neither. */
export function kinClientsSide(
  lookedAfter: KinClientsFilter["lookedAfter"],
  me: KinPersonId | null,
): KinMineSide | null {
  if (lookedAfter === "anyone") return "everyone";
  return lookedAfter._tag === "person" && lookedAfter.personId === me ? "mine" : null;
}

/**
 * Which side Deals and Docs last showed, kept as `kinClientsChosenAtom` keeps Clients' (whose
 * side is its `lookedAfter`), by the same key and for as long.
 */
export const kinMineChosenAtom = Atom.family((_viewer: string) =>
  Atom.make<{ readonly deals?: KinMineSide; readonly docs?: KinMineSide }>({}).pipe(Atom.keepAlive),
);

const lookedAfterKey = (who: KinClientsFilter["lookedAfter"]) =>
  who === "anyone" ? who : kinWorkPrincipalKey(who);

export const kinClientsSameFilter = (a: KinClientsFilter, b: KinClientsFilter) =>
  a.show === b.show &&
  lookedAfterKey(a.lookedAfter) === lookedAfterKey(b.lookedAfter) &&
  a.text.trim() === b.text.trim() &&
  (a.cameFrom ?? null) === (b.cameFrom ?? null) &&
  (a.tag ?? null) === (b.tag ?? null);

const SHOW_QUERY: Record<KinClientsShow, Partial<KinPartiesInput>> = {
  open: {},
  prospects: { prospect: true },
  clients: { kind: "client" },
  vendors: { kind: "vendor" },
  closed: { active: false },
};

export function kinClientsQuery(
  orgId: KinOrgId,
  filter: KinClientsFilter,
): Omit<KinPartiesInput, "cursor" | "limit"> {
  const text = filter.text.trim().slice(0, 200);
  return {
    orgId,
    ...SHOW_QUERY[filter.show],
    ...(filter.lookedAfter === "anyone" ? {} : { owner: filter.lookedAfter }),
    ...(text === "" ? {} : { text }),
    ...(filter.cameFrom == null ? {} : { source: filter.cameFrom }),
    ...(filter.tag == null ? {} : { tag: filter.tag }),
  };
}

/** The Clients list a campaign's count opens: who came from it, as that count reads them. */
/** What a campaign's result row opens: the list that count counts, and its title. */
export type KinCampaignResultOpen =
  | { readonly to: "contacts"; readonly title: string; readonly input: KinContactListInput }
  | { readonly to: "clients"; readonly title: string; readonly filter: KinClientsFilter }
  | { readonly to: "deals"; readonly title: string; readonly input: KinDealsInput };

export function kinCampaignResultOpens(
  orgId: KinOrgId,
  key: string,
  name: string,
  id: KinCampaignResultId,
): KinCampaignResultOpen {
  if (id === "audience") return { to: "contacts", title: name, input: { orgId, campaign: key } };
  if (id === "deals" || id === "won")
    return {
      to: "deals",
      title: `${id === "won" ? KIN_MARKETING.won : KIN_MARKETING.deals}: ${name}`,
      input: { orgId, campaign: key as KinRecordKey, state: id === "won" ? "won" : "open" },
    };
  return {
    to: "clients",
    title: `${KIN_MARKETING.cameFrom}: ${name}`,
    filter: {
      ...KIN_CLIENTS_DEFAULT_FILTER,
      show: id,
      cameFrom: `${KIN_CAMPAIGN_SOURCE}${key}`,
    },
  };
}

/** "Me", "Anyone", or whoever else was picked, as the filter's chip names it. */
export function kinClientsLookedAfterLabel(
  who: KinClientsFilter["lookedAfter"],
  names: KinWorkNames,
): string {
  if (who === "anyone") return KIN_CLIENTS.anyone;
  return kinWorkName(who, names, KIN_CLIENTS.me);
}

/** Everyone else who could look after a client, people before agents, each by name. */
export function kinClientsLookedAfterChoices(
  names: Pick<KinWorkNames, "people" | "agents" | "retired" | "me">,
): ReadonlyArray<{ readonly who: KinWorkPrincipal; readonly key: string; readonly name: string }> {
  const people = [...names.people]
    .filter(([personId]) => personId !== names.me)
    .map(([personId, name]) => ({ who: { _tag: "person", personId } as KinWorkPrincipal, name }));
  const agents = [...names.agents]
    .filter(([agentId]) => names.retired?.has(agentId) !== true)
    .map(([agentId, name]) => ({ who: { _tag: "agent", agentId } as KinWorkPrincipal, name }));
  const byName = (a: { readonly name: string }, b: { readonly name: string }) =>
    a.name.localeCompare(b.name);
  return [...people.sort(byName), ...agents.sort(byName)].map((one) => ({
    ...one,
    key: kinWorkPrincipalKey(one.who),
  }));
}

type Owed = Pick<KinPartyRow, "weOwe" | "theyOwe" | "late" | "overdue" | "owed">;

/** "₹47,200 owed · 2 to do (1 late) · Waiting on 1 (1 overdue)", or "Nothing open". */
function kinOwedLine(owed: Owed): string {
  const parts = [
    owed.owed === undefined || owed.owed.length === 0 ? null : `${kinTotalsText(owed.owed)} owed`,
    owed.weOwe > 0 ? `${owed.weOwe} to do${owed.late > 0 ? ` (${owed.late} late)` : ""}` : null,
    owed.theyOwe > 0
      ? `Waiting on ${owed.theyOwe}${owed.overdue > 0 ? ` (${owed.overdue} overdue)` : ""}`
      : null,
  ].filter((part) => part !== null);
  return parts.length === 0 ? "Nothing open" : parts.join(" · ");
}

export interface KinClientRowView {
  readonly key: KinRecordKey;
  readonly name: string;
  /** "Prospect" ahead of the line, in the accent colour; null for a client or a vendor. */
  readonly mark: string | null;
  /** "Vendor · 2 to do (1 late) · Waiting on 1", or a prospect's "Zoya" after its mark; "Contact: Ola · …" when the search found it through Ola. */
  readonly line: string;
  /** "Next: Monthly report, Fri 14 Nov", or "No next step"; null for a vendor with nothing owed. */
  readonly next: string | null;
  /** `next` says there is no next step: shown in amber. */
  readonly noNext: boolean;
  /** Something either side owes is past its date. */
  readonly late: boolean;
  /** The line's one urgent fact: red for overdue money, amber for a month without contact. */
  readonly tone: "bad" | "warn" | null;
  /** The next step is late: said in red. */
  readonly nextLate: boolean;
  readonly private: boolean;
  readonly closed: boolean;
  readonly accessibilityLabel: string;
}

/** Days without logged contact after which a client's row says so in amber. */
const QUIET_DAYS = 30;

export function kinClientRow(row: KinPartyRow, names: KinWorkNames, now: Date): KinClientRowView {
  const prospect = row.prospect === true;
  const who = kinWorkName(row.owner, names);
  // A teammate's row comes without counts (and without a contact day): it names, it doesn't count.
  const counted = row.lastContactAt !== undefined;
  const overdue = row.owedOverdue ?? [];
  const quiet =
    row.lastContactAt == null ? null : daysBetween(row.lastContactAt, now) >= QUIET_DAYS;
  // One fact the row leads with: overdue money, else a month or more without contact.
  const tone: KinClientRowView["tone"] = !row.active
    ? null
    : overdue.length > 0
      ? "bad"
      : quiet === true && row.kind === "client" && !prospect
        ? "warn"
        : null;
  const line = [
    row.contact === undefined ? null : KIN_CLIENTS.foundContact(row.contact),
    row.kind === "vendor" ? KIN_CLIENTS.kindVendor : null,
    prospect && who !== "You" ? who : null,
    !row.active
      ? KIN_CLIENTS.closed
      : tone === "bad"
        ? `${kinTotalsText(overdue)} overdue · ${kinCount(row.oldestOverdueDays ?? 0, "day")}`
        : prospect || !counted
          ? null
          : kinOwedLine(row),
    row.active && row.kind === "client" && !prospect && tone !== "bad"
      ? tone === "warn"
        ? `Last contact ${daysBetween(row.lastContactAt!, now)} days ago`
        : kinLastContactLine(row.lastContactAt, now)
      : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");
  const day = row.next === null ? null : kinWorkDueText(row.next, names, now);
  const noNext = row.next === null && row.active && row.kind === "client" && counted;
  const source = prospect ? (row.source?.trim() ?? "") : "";
  const next =
    row.next !== null
      ? `${row.next.late ? "Late" : "Next"}: ${row.next.title}${day === null ? "" : `, ${row.next.late ? "was due " : ""}${day}`}`
      : noNext
        ? `${KIN_CLIENTS.noNextStep}${source === "" ? "" : ` · from ${source}`}`
        : null;
  const late = row.late > 0 || row.overdue > 0;
  const mark = prospect ? KIN_CLIENTS.kindProspect : null;
  return {
    key: row.key,
    name: row.name,
    mark,
    line,
    next,
    noNext,
    late,
    tone,
    nextLate: row.next?.late === true,
    private: row.sensitive,
    closed: !row.active,
    accessibilityLabel: [row.name, mark, line, next, row.sensitive ? "Private" : null]
      .filter((part) => part !== null && part !== "")
      .join(". "),
  };
}

/**
 * "Search 150 clients": the box says how many it covers, from the total the list already has,
 * once there are enough to search and while nothing is typed.
 */
export function kinClientsSearchLabel(label: string, text: string, total: number | null): string {
  if (total === null || total < 2 || text !== "") return label;
  return label.replace(/^Search (.+)$/, (_all, what: string) => `Search ${total} ${what}`);
}

/** Why the clients list shows nothing, and whether to offer a new client. */
export function kinClientsNothing(
  filter: KinClientsFilter,
  scope: KinViewerScope = KIN_SCOPE_ALL,
  me: KinPersonId | null = null,
  /** What the rest is called where it is one tap away: the phone's switch says Everyone. */
  rest: string = KIN_CLIENTS.anyone,
): {
  readonly title: string;
  readonly detail: string;
  readonly offerNew: boolean;
} {
  const text = filter.text.trim();
  if (text !== "")
    return { title: `Nothing matches “${text}”`, detail: "Try another name.", offerNew: false };
  if (filter.show === "closed")
    return {
      title: "No closed clients",
      detail: "A client you close shows up here, with its history.",
      offerNew: false,
    };
  const narrowed = SHOW_NOTHING[filter.show];
  if (narrowed !== null) return { ...narrowed, offerNew: filter.show === "prospects" };
  if (filter.lookedAfter !== "anyone")
    return filter.lookedAfter._tag === "person" && filter.lookedAfter.personId === me
      ? {
          title: "You don't look after any yet",
          detail: `Add a prospect, or show ${rest} to see the rest.`,
          offerNew: true,
        }
      : {
          title: "They don't look after any yet",
          detail: "Show Anyone to see every client and prospect.",
          offerNew: false,
        };
  const shown = kinNothingShown("clients", scope);
  // A teammate with Clients on may still add a prospect; the button shows only to whoever can.
  if (shown !== null) return { ...shown, offerNew: true };
  return {
    title: "No clients or prospects yet",
    detail:
      "Add the companies you sell to or work for. A prospect becomes a client when you make it one. Or paste a contract into a chat with an agent and ask it to set the client up.",
    offerNew: true,
  };
}

const SHOW_NOTHING: Record<
  Exclude<KinClientsShow, "closed">,
  { readonly title: string; readonly detail: string } | null
> = {
  open: null,
  prospects: { title: "No prospects", detail: "Companies you haven't sold to yet show here." },
  clients: { title: "No clients", detail: "A prospect you make a client shows here." },
  vendors: { title: "No vendors", detail: "Companies you buy from show here." },
};

export interface KinContactLink {
  readonly text: string;
  readonly href: string | null;
}

export interface KinContactView {
  readonly key: KinRecordKey;
  readonly rev: number;
  readonly name: string;
  readonly role: string | null;
  /** What to show and what a tap opens; `href` is null when it doesn't look like one. */
  readonly email: KinContactLink | null;
  readonly phone: KinContactLink | null;
  /** Every one, main first; the main one is `email` or `phone`. */
  readonly emails: ReadonlyArray<KinContactLink>;
  readonly phones: ReadonlyArray<KinContactLink>;
  readonly notes: string | null;
  /** No longer someone to reach there. */
  readonly closed: boolean;
  /** Each opens its list: every contact carrying it. */
  readonly tags: ReadonlyArray<string>;
  readonly accessibilityLabel: string;
}

/** The bar a contact's email must clear before a row offers to mail it; forms check the same. */
export const kinContactEmailOk = (email: string) => /^[^\s@]+@[^\s@]+$/.test(email);
/** Anything with a digit can be dialled: short internal lines and extensions included. */
export const kinContactPhoneOk = (phone: string) => /\d/.test(phone);

const emailHref = (email: string) => (kinContactEmailOk(email) ? `mailto:${email}` : null);
const phoneHref = (phone: string) => {
  const [line = "", extension] = phone.split(/\s*(?:ext\.?|x|#)\s*/i);
  const number = line.replace(/[^\d+]/g, "");
  if (!/\d/.test(number)) return null;
  const ext = extension?.replace(/\D/g, "") ?? "";
  return `tel:${number}${ext === "" ? "" : `;ext=${ext}`}`;
};

/** An older host sends only the main one. */
const allOf = (all: ReadonlyArray<string>, one: string | null) =>
  all.length > 0 ? all : one === null ? [] : [one];

function kinContactView(contact: KinContact): KinContactView {
  const notes = contact.notes.trim();
  const emails = allOf(contact.emails, contact.email).map((text) => ({
    text,
    href: emailHref(text),
  }));
  const phones = allOf(contact.phones, contact.phone).map((text) => ({
    text,
    href: phoneHref(text),
  }));
  return {
    key: contact.key,
    rev: contact.rev,
    name: contact.name,
    role: contact.role,
    email: emails[0] ?? null,
    phone: phones[0] ?? null,
    emails,
    phones,
    notes: notes === "" ? null : notes,
    closed: !contact.active,
    tags: contact.tags ?? [],
    accessibilityLabel: [contact.name, contact.role, contact.active ? null : "No longer a contact"]
      .filter((part) => part !== null)
      .join(". "),
  };
}

/** One side of what is owed: the rows read, and how many more the host has. */
/** A client's or deal's row, with its "Promised" mark and where it was made when it is a promise. */
export type KinOwedRowView = KinWorkRowView & { readonly promise: KinPromiseView | null };

export interface KinOwedView {
  readonly rows: ReadonlyArray<KinOwedRowView>;
  readonly total: number;
  /** "See all 62"; null when everything is shown. */
  readonly more: string | null;
}

/** The soonest open thing we owe a client or prospect: the first thing its page shows. */
export interface KinClientNextView {
  readonly key: KinRecordKey;
  readonly title: string;
  /** "Today · Zoya · W-44", "Was due Wed 18 Nov · You · W-38". */
  readonly line: string;
  readonly late: boolean;
}

/** What this reader may do on a client's page; the host checks each change again. */
export type KinClientCan = NonNullable<KinPartyPage["can"]>;

const CAN_ALL: KinClientCan = { edit: true, log: true, owner: true };
const CAN_NONE: KinClientCan = { edit: false, log: false, owner: false };

export interface KinClientCreditView {
  readonly key: KinRecordKey;
  /** "$1,200.00 from 4 Nov" */
  readonly line: string;
}

export interface KinClientPageView {
  readonly key: KinRecordKey;
  /** Whether it offers making anything new under it: not while Clients is off. */
  readonly adds: boolean;
  readonly rev: number;
  readonly ref: KinWorkRef;
  readonly name: string;
  readonly vendor: boolean;
  readonly prospect: boolean;
  /** "Prospect · from Harbour trade fair", "Vendor · Closed". */
  readonly line: string;
  readonly lookedAfter: { readonly name: string; readonly avatar: KinAvatarView };
  /** Null for a vendor, which has no Next step row; `next: null` inside says there is none. */
  readonly nextStep: { readonly next: KinClientNextView | null } | null;
  readonly source: string | null;
  readonly tags: ReadonlyArray<string>;
  readonly can: KinClientCan;
  readonly closed: boolean;
  readonly privacy: KinWorkPrivacy;
  readonly weOwe: KinOwedView;
  readonly theyOwe: KinOwedView;
  /** "Renews 1 Mar · notice by 31 Dec" under the name; amber when `soon`. Null with no renewal. */
  readonly contract: { readonly text: string; readonly soon: boolean } | null;
  /** The first few; `projectsMore` opens the rest in Projects. */
  readonly projects: ReadonlyArray<KinProjectRowView>;
  readonly projectsMore: string | null;
  /** All that came; `contactsMore` folds them past `shown`. */
  readonly contacts: ReadonlyArray<KinContactView>;
  /** `list`: more than came, so the row opens the client's contact list rather than unfolding. */
  readonly contactsMore: {
    readonly label: string;
    readonly shown: number;
    readonly list: boolean;
  } | null;
  /** Who adds and changes its contacts, for a reader who can't; null for one who can. */
  readonly contactsWho: string | null;
  readonly terms: string | null;
  readonly address: string | null;
  /** "GSTIN 27ABCDE1234F1Z5 · Maharashtra", or outside India "Tax number …"; null when unset. */
  readonly tax: string | null;
  /** "Accounts for the tax themselves: invoices carry no tax." when on; null otherwise. */
  readonly accountsForTax: string | null;
  readonly notes: string | null;
  /** Newest first; null from a host before contact logs. */
  readonly touches: ReadonlyArray<KinTouchView> | null;
  readonly lastContact: string | null;
  /** Unapplied advance credits this reader may see, oldest first; empty when none or hidden. */
  readonly credit: ReadonlyArray<KinClientCreditView>;
}

/** How many of a client's contacts and projects its page shows before one row folds the rest. */
const KIN_CLIENT_PAGE_SHOWN = 10;

export function kinClientPageView(
  page: KinPartyPage,
  names: KinWorkNames,
  now: Date,
  /** A host before prospects sends no `can`: there only the owner level changes a client. */
  ownerLevel: boolean,
  /** The company's sections: a renamed Clients names the kind line too. */
  shell?: KinShell | null,
  /** The company's country; undefined or "IN" shows India's GSTIN/state format. */
  country?: string | null,
  /** How many projects show before "All N projects": the phone shows 3, the web 5. */
  projectsShown: number = KIN_CLIENT_PAGE_SHOWN,
): KinClientPageView {
  const india = country === undefined || country === "IN";
  const { party } = page;
  const ref = { key: party.key, title: party.name };
  const weOwe = page.weOwe.records.map((record) =>
    kinWorkRow(record, names, now, { party: ref, project: null, sided: true }),
  );
  const owed = (side: KinPartyPage["weOwe"], rows: ReadonlyArray<KinWorkRowView>): KinOwedView => ({
    rows: rows.map((row, index) => ({ ...row, promise: kinPromiseOf(side.records[index]!) })),
    total: side.total,
    more: side.total > side.records.length ? `See all ${side.total}` : null,
  });
  const theyOwe = page.theyOwe.records.map((record) =>
    kinWorkRow(record, names, now, { party: ref, project: null, sided: true }),
  );
  const prospect = party.prospect === true;
  const vendor = party.kind === "vendor";
  const source = party.source?.trim() || null;
  const notes = party.notes.trim();
  const terms = party.terms?.trim() ?? "";
  const touches =
    page.touches === undefined ? null : page.touches.map((touch) => kinTouchView(touch, now));
  const can = page.can ?? (ownerLevel ? CAN_ALL : CAN_NONE);
  const lookedAfter = kinWorkName(party.owner, names);
  const contactsTotal = page.contactsTotal ?? page.contacts.length;
  const projectsTotal = page.projectsTotal ?? page.projects.length;
  return {
    key: party.key,
    rev: party.rev,
    ref,
    name: party.name,
    adds: kinSectionOn(shell, "clients"),
    vendor,
    prospect,
    line: [
      vendor
        ? KIN_CLIENTS.kindVendor
        : prospect
          ? KIN_CLIENTS.kindProspect
          : kinSectionNamed(shell, KIN_CLIENTS.kindClient),
      party.active ? null : KIN_CLIENTS.closed,
      source === null ? null : `from ${source}`,
    ]
      .filter((part) => part !== null)
      .join(" · "),
    lookedAfter: { name: lookedAfter, avatar: kinWorkAvatar(party.owner) },
    nextStep: vendor ? null : { next: kinClientNext(party, weOwe, names, now) },
    source,
    tags: party.tags ?? [],
    can,
    closed: !party.active,
    privacy: {
      private: party.sensitive,
      inherited: false,
      note: party.sensitive ? KIN_CLIENTS.privateOn : KIN_CLIENTS.privateOff,
    },
    weOwe: owed(page.weOwe, weOwe),
    theyOwe: owed(page.theyOwe, theyOwe),
    contract: kinContractLine(page.contract),
    projects: page.projects
      .slice(0, projectsShown)
      .map((row) => kinProjectRow(row, names, now, ref)),
    projectsMore: projectsTotal > projectsShown ? KIN_CLIENTS.allProjects(projectsTotal) : null,
    contacts: page.contacts.map(kinContactView),
    // Contacts are edited here, so all of them unfold in place; only past what came do they open
    // the client's contact list.
    contactsMore:
      contactsTotal > KIN_CLIENT_PAGE_SHOWN
        ? {
            label: KIN_CLIENTS.allContacts(contactsTotal),
            shown: KIN_CLIENT_PAGE_SHOWN,
            list: contactsTotal > page.contacts.length,
          }
        : null,
    contactsWho: (can.contacts ?? can.edit) ? null : KIN_CLIENTS.contactsWho(lookedAfter, vendor),
    terms: terms === "" ? null : terms,
    address: party.address?.trim() || null,
    tax: india
      ? [party.gstin === null ? null : `GSTIN ${party.gstin}`, party.placeOfSupply?.trim() || null]
          .filter((part) => part !== null)
          .join(" · ") || null
      : party.gstin === null
        ? null
        : `${KIN_BILL_TO.taxNumber} ${party.gstin}`,
    accountsForTax:
      party.accountsForTax === true ? kinSectionNamed(shell, KIN_CLIENTS.accountsForTax) : null,
    notes: notes === "" ? null : notes,
    touches,
    lastContact:
      (party.kind === "client" ? kinClientContactLine(party, touches?.[0], now) : null) ??
      (touches?.length === 0 ? KIN_CLIENTS.noneLogged : null),
    credit: (page.credit ?? []).map((one) => ({
      key: one.key,
      line: KIN_CLIENTS.creditFrom(
        kinMoneyText(one.amount, true),
        formatKinWhen(Date.parse(`${one.receivedOn}T12:00:00Z`), "date", {
          zone: "UTC",
          locale: KIN_TEXT_LOCALE,
        }),
      ),
    })),
  };
}

function kinClientNext(
  party: KinPartyPage["party"],
  weOwe: ReadonlyArray<KinWorkRowView>,
  names: KinWorkNames,
  now: Date,
): KinClientNextView | null {
  const next = party.next;
  if (next === null) return null;
  const day = kinWorkDueText(next, names, now);
  const row = weOwe.find((held) => held.key === next.key);
  const when =
    day === null ? null : next.late ? `Was due ${day}` : day.charAt(0).toUpperCase() + day.slice(1);
  return {
    key: next.key,
    title: next.title,
    line: [when, row?.holder ?? null].filter((part) => part !== null).join(" · "),
    late: next.late,
  };
}

/** Every key a client page shows something of: a change naming one means the page is behind. */
export const kinClientPageKeys = (page: KinPartyPage): ReadonlySet<string> =>
  new Set([
    page.party.key,
    ...page.contacts.map((contact) => contact.key),
    ...page.projects.map((project) => project.key),
    ...page.weOwe.records.map((record) => record.key),
    ...page.theyOwe.records.map((record) => record.key),
    ...(page.credit ?? []).map((one) => one.key),
  ]);

// A client's page, opened short

export const KIN_CLIENT_PAGE = {
  next: "Next",
  noNext: "Nothing open for them.",
  addFirst: "Add a first step",
  allOpen: (total: number) => `All ${kinCount(total, "open task")}`,
  waitingOnThem: "Waiting on them",
  asked: (days: number) =>
    days === 0 ? "asked today" : days === 1 ? "asked yesterday" : `asked ${days} days ago`,
  owes: (amount: string) => `Owes ${amount}`,
  overdueBy: (amount: string, days: number) => `${amount} overdue by ${kinCount(days, "day")}`,
  nothingOwed: "Nothing owed",
  call: "Call",
  email: "Email",
  deals: "Deals",
  invoices: "Invoices and quotes",
  files: "Files",
  lastContact: "Last contact",
  detailsAndHistory: "Details and history",
  contactsSummary: (names: ReadonlyArray<string>, total: number) => {
    const shown = names.slice(0, 2);
    const rest = total - shown.length;
    const list = rest > 0 ? `${shown.join(", ")} and ${rest} more` : andList(shown);
    return total <= 1 ? list : `${total} · ${list}`;
  },
  filesSummary: (total: number, newest: string | null) =>
    newest === null ? String(total) : `${total} · newest: ${newest}`,
  /** The Last contact row's line, which its title already starts: "Nov 21, 9 days ago: Call". */
  lastContactSummary: (line: string | null, total?: number) => {
    const shown =
      line === null
        ? null
        : line.replace(/^Last contact (\S)/, (_all, first: string) => first.toUpperCase());
    return total === undefined ? shown : [shown, `${total} logged`].filter(Boolean).join(" · ");
  },
  /** Under the last few contacts, when the log holds more: where the rest are. */
  newestOf: (shown: number, total: number) =>
    `The newest ${shown} of ${total}. The rest are in History.`,
  /** "Booking app phase two · ₹6,40,000", then "and 2 more" past the first. */
  dealsSummary: (first: { readonly title: string; readonly value: string | null }, count: number) =>
    [first.title, first.value, count > 1 ? `and ${count - 1} more` : null]
      .filter((part) => part !== null)
      .join(" · "),
};

/** "Booking flow v4.pdf, today": the most recently changed of what came. */
export function kinClientNewestFile(
  docs: ReadonlyArray<{ readonly title: string; readonly updatedAt: string }>,
  now: Date,
): string | null {
  const newest = docs.reduce<(typeof docs)[number] | null>(
    (held, doc) => (held === null || doc.updatedAt > held.updatedAt ? doc : held),
    null,
  );
  return newest === null
    ? null
    : `${newest.title}, ${formatKinTime(new Date(newest.updatedAt), now)}`;
}

/** How many of a client's next steps its page shows before "All N open tasks". */
const KIN_CLIENT_NEXT_SHOWN = 5;
/** How many projects a client's page shows: the phone keeps the folds on its second screen. */
export const KIN_CLIENT_PROJECTS_SHOWN = { phone: 3, web: 5 } as const;

export interface KinClientNextList {
  /** Late first, then due today, then what waits on them (oldest ask first), then by date. */
  readonly rows: ReadonlyArray<KinOwedRowView & { readonly theirs: boolean }>;
  /** Every open task either way, as the host counts them. */
  readonly total: number;
  /** "All 20 open tasks"; null when every one shows. */
  readonly more: string | null;
}

const rank = (record: KinRecord, names: KinWorkNames, now: Date) => {
  if (record.late) return 0;
  if (kinWorkDueDays(record, names, now) === 0) return 1;
  return record.side === "theirs" ? 2 : 3;
};

/**
 * One Next list for both sides of a client: what we do for them and what waits on them. A row
 * waiting on them says so, and how long ago it was asked, where its holder would be.
 */
export function kinClientNextList(
  page: Pick<KinPartyPage, "party" | "weOwe" | "theyOwe">,
  names: KinWorkNames,
  now: Date,
  shown: number = KIN_CLIENT_NEXT_SHOWN,
): KinClientNextList {
  const ref = { key: page.party.key, title: page.party.name };
  const due = (record: KinRecord) =>
    record.dueAt === null ? Number.POSITIVE_INFINITY : Date.parse(record.dueAt);
  const ordered = [...page.weOwe.records, ...page.theyOwe.records].sort(
    (a, b) =>
      rank(a, names, now) - rank(b, names, now) ||
      (rank(a, names, now) === 2
        ? Date.parse(a.createdAt) - Date.parse(b.createdAt)
        : due(a) - due(b)) ||
      a.key.localeCompare(b.key),
  );
  const total = page.weOwe.total + page.theyOwe.total;
  return {
    rows: ordered.slice(0, shown).map((record) => {
      const row = kinWorkRow(record, names, now, { party: ref, project: null, sided: true });
      const theirs = record.side === "theirs";
      if (!theirs) return { ...row, promise: kinPromiseOf(record), theirs };
      const asked = KIN_CLIENT_PAGE.asked(daysBetween(record.createdAt, now));
      const detail = [asked, row.due].filter((part) => part !== null).join(" · ");
      return {
        ...row,
        holder: KIN_CLIENT_PAGE.waitingOnThem,
        detail,
        line: `${KIN_CLIENT_PAGE.waitingOnThem} · ${detail}`,
        promise: kinPromiseOf(record),
        theirs,
      };
    }),
    total,
    more: total > shown ? KIN_CLIENT_PAGE.allOpen(total) : null,
  };
}

/** Who to call first: the first contact still there; null with none. */
export const kinClientMainContact = (
  contacts: ReadonlyArray<KinContactView>,
): KinContactView | null => contacts.find((contact) => !contact.closed) ?? null;

export interface KinClientOwesView {
  /** "Owes ₹2,48,000", or "Nothing owed". */
  readonly line: string;
  /** "₹96,000 overdue by 18 days", in red; null when nothing is overdue. */
  readonly overdue: string | null;
}

/**
 * What a client owes, from the figures its page already carries. Null for a vendor, or where the
 * reader doesn't see Money: they get no line, not a "Nothing owed" that may not be true.
 */
export function kinClientOwes(
  party: Pick<KinPartyPage["party"], "kind" | "owed" | "owedOverdue" | "oldestOverdueDays">,
  seesMoney: boolean,
): KinClientOwesView | null {
  if (party.kind === "vendor" || !seesMoney) return null;
  const owed = party.owed ?? [];
  if (owed.length === 0) return { line: KIN_CLIENT_PAGE.nothingOwed, overdue: null };
  const overdue = party.owedOverdue ?? [];
  return {
    line: KIN_CLIENT_PAGE.owes(kinTotalsText(owed)),
    overdue:
      overdue.length === 0
        ? null
        : KIN_CLIENT_PAGE.overdueBy(kinTotalsText(overdue), party.oldestOverdueDays ?? 0),
  };
}

/**
 * What closing a client leaves behind, said before it happens: what it still owes stays in Money,
 * its open tasks stay in Tasks.
 */
export function kinClientCloseDetail(
  owes: KinClientOwesView | null,
  party: Pick<KinPartyPage["party"], "owed" | "owedOverdue">,
  openTasks: number,
): string {
  const owed = party.owed ?? [];
  const overdue = party.owedOverdue ?? [];
  return [
    owes === null || owed.length === 0
      ? null
      : overdue.length === 0
        ? `It still owes ${kinTotalsText(owed)}; that stays in Money.`
        : `It still owes ${kinTotalsText(owed)}, of which ${kinTotalsText(overdue)} is overdue; that stays in Money.`,
    openTasks === 0
      ? null
      : `Its ${kinCount(openTasks, "open task")} ${openTasks === 1 ? "stays" : "stay"} in Tasks.`,
    "You can reopen it from More.",
  ]
    .filter((part) => part !== null)
    .join(" ");
}

// Projects

export interface KinProjectsFilter {
  readonly view: KinProjectState;
  readonly text: string;
  /** One client's projects, as its page's "All N projects" opens them. */
  readonly party?: KinWorkRef;
}

export const KIN_PROJECTS_DEFAULT_FILTER: KinProjectsFilter = { view: "open", text: "" };

export const KIN_PROJECT_VIEWS: ReadonlyArray<{
  readonly id: KinProjectState;
  readonly label: string;
}> = [
  { id: "open", label: "Under way" },
  { id: "done", label: "Done" },
  { id: "dropped", label: "Dropped" },
];

export const kinProjectsSameFilter = (a: KinProjectsFilter, b: KinProjectsFilter) =>
  a.view === b.view && a.text.trim() === b.text.trim() && a.party?.key === b.party?.key;

export function kinProjectsQuery(
  orgId: KinOrgId,
  filter: KinProjectsFilter,
): Omit<KinProjectsInput, "cursor" | "limit"> {
  const text = filter.text.trim().slice(0, 200);
  return {
    orgId,
    state: filter.view,
    ...(text === "" ? {} : { text }),
    ...(filter.party === undefined ? {} : { party: filter.party.key }),
  };
}

/** The one removable chip: what the list narrows to, or null when it shows what is under way. */
export function kinProjectsChip(filter: KinProjectsFilter): string | null {
  const view =
    filter.view === KIN_PROJECTS_DEFAULT_FILTER.view
      ? null
      : (KIN_PROJECT_VIEWS.find((one) => one.id === filter.view)?.label ?? null);
  const parts = [view, filter.party?.title ?? null].filter((part) => part !== null);
  return parts.length === 0 ? null : parts.join(" · ");
}

/** How a project is going, as the host worked it out. Shown, never typed. */
export interface KinHealthView {
  readonly id: KinProjectHealth;
  readonly label: string;
  readonly tone: "good" | "warning" | "bad";
}

const HEALTH: Record<KinProjectHealth, KinHealthView> = {
  on_track: { id: "on_track", label: "On track", tone: "good" },
  at_risk: { id: "at_risk", label: "At risk", tone: "warning" },
  late: { id: "late", label: "Late", tone: "bad" },
};

/** How many of each list a project's page shows before its counted row: the phone fits fewer. */
export const KIN_PROJECT_SHOWN = {
  phone: { tasks: 4, people: 5, docs: 3 },
  web: { tasks: 7, people: 8, docs: 5 },
} as const;

const PROJECT_CLOSED: Record<KinProjectState, string | null> = {
  open: null,
  done: "Done",
  dropped: "Dropped",
};

export interface KinProjectRowView {
  readonly key: KinRecordKey;
  readonly name: string;
  /** Null once the project is done or dropped. */
  readonly health: KinHealthView | null;
  /** "Acme · Meera · 5 open · 1 late · target Fri 14 Nov": client, lead, counts, target. */
  readonly line: string;
  readonly private: boolean;
  readonly accessibilityLabel: string;
}

function kinProjectRow(
  row: KinProjectRow,
  names: KinWorkNames,
  now: Date,
  /** The client whose page the row is on, which it needn't repeat. */
  within?: KinWorkRef,
): KinProjectRowView {
  const target = kinWorkDueText({ dueAt: row.targetAt, dueAllDay: row.targetAllDay }, names, now);
  const health = row.health === null ? null : HEALTH[row.health];
  const line = [
    row.party === null || row.party.key === within?.key ? null : row.party.title,
    kinWorkName(row.owner, names),
    PROJECT_CLOSED[row.state],
    row.state === "open" ? `${row.open} open` : null,
    row.late > 0 ? `${row.late} late` : null,
    target === null || row.state !== "open" ? null : `target ${target}`,
  ]
    .filter((part) => part !== null)
    .join(" · ");
  const isPrivate = row.sensitive || row.sensitiveInherited;
  return {
    key: row.key,
    name: row.name,
    health,
    line,
    private: isPrivate,
    accessibilityLabel: [row.name, health?.label ?? null, line, isPrivate ? "Private" : null]
      .filter((part) => part !== null)
      .join(". "),
  };
}

/** Why the projects list shows nothing, and whether to offer a new project. */
export function kinProjectsNothing(
  filter: KinProjectsFilter,
  scope: KinViewerScope = KIN_SCOPE_ALL,
): {
  readonly title: string;
  readonly detail: string;
  readonly offerNew: boolean;
} {
  const text = filter.text.trim();
  if (text !== "")
    return { title: `Nothing matches “${text}”`, detail: "Try another name.", offerNew: false };
  if (filter.view === "done")
    return {
      title: "Nothing finished yet",
      detail: "Projects you mark done show up here.",
      offerNew: false,
    };
  if (filter.view === "dropped")
    return { title: "Nothing dropped", detail: "Projects you drop show up here.", offerNew: false };
  const shown = kinNothingShown("projects", scope);
  if (shown !== null) return { ...shown, offerNew: false };
  return {
    title: "No projects yet",
    detail:
      "Add a project to see at a glance how it's going, what's blocked and what's due next. Or ask an agent to break a piece of work into tasks.",
    offerNew: true,
  };
}

/** The Clients place's views: who the company works with, what it hopes to win, and the work. */
export type KinClientsTab = "clients" | "deals" | "projects";

const KIN_CLIENTS_TABS: ReadonlyArray<{
  readonly id: KinClientsTab;
  readonly label: string;
}> = [
  { id: "clients", label: KIN_CLIENTS.title },
  { id: "deals", label: "Deals" },
  { id: "projects", label: KIN_PROJECTS.title },
];

/**
 * The views this person has. `seesDeals`: the owner level or Clients on, while the company runs
 * deals (`kinSectionOn`).
 */
export const kinClientsTabs = (seesDeals: boolean) =>
  seesDeals ? KIN_CLIENTS_TABS : KIN_CLIENTS_TABS.filter((held) => held.id !== "deals");

/** The view to show for an asked one: a view they lack, such as Deals, shows Clients. */
export const kinClientsTabShown = (tab: KinClientsTab, seesDeals: boolean): KinClientsTab =>
  kinClientsTabs(seesDeals).some((held) => held.id === tab) ? tab : "clients";

const KIN_PROJECTS_NO_CLIENT = "Not for a client";

export interface KinProjectsGroupView {
  readonly id: string;
  readonly title: string;
  /** The client the heading opens; null for projects with no client. */
  readonly party: KinRecordKey | null;
  readonly rows: ReadonlyArray<KinProjectRowView>;
}

/** The Projects tab: projects under their client by name, then those that are not for a client. */
export function kinProjectsByClient(
  rows: ReadonlyArray<KinProjectRow>,
  names: KinWorkNames,
  now: Date,
): ReadonlyArray<KinProjectsGroupView> {
  const groups = new Map<
    string,
    { title: string; party: KinRecordKey | null; rows: KinProjectRowView[] }
  >();
  for (const row of rows) {
    const id = row.party === null ? "none" : `client:${row.party.key}`;
    const group = groups.get(id) ?? {
      title: row.party?.title ?? KIN_PROJECTS_NO_CLIENT,
      party: row.party?.key ?? null,
      rows: [],
    };
    // Under its client's heading, the row needn't name the client again.
    group.rows.push(kinProjectRow(row, names, now, row.party ?? undefined));
    groups.set(id, group);
  }
  return [...groups.entries()]
    .map(([id, group]) => ({ id, ...group }))
    .sort((a, b) =>
      a.party === null ? 1 : b.party === null ? -1 : a.title.localeCompare(b.title),
    );
}

/**
 * How many projects a client's heading counts: only with two or more, and only once the whole
 * list has come, since a page holds projects by target date and a client's may be on the next.
 */
export const kinProjectsGroupCount = (group: KinProjectsGroupView, more: boolean) =>
  more || group.rows.length < 2 ? null : group.rows.length;

/** The line a finished projects list ends on, so its end is never a silent stop. */
export function kinProjectsEnd(filter: KinProjectsFilter, shown: number, more: boolean) {
  if (more || shown === 0) return null;
  const kind = filter.view === "open" ? "open" : filter.view;
  return `That's everything · ${shown.toLocaleString()} ${kind} ${shown === 1 ? "project" : "projects"}`;
}

export interface KinWorkTimelineLine {
  readonly key: string;
  /** "9:41" today, "7 Nov" otherwise. */
  readonly when: string;
  readonly text: string;
  /** What it happened to, when that isn't the page's own client or project. */
  readonly about: string | null;
  /** The task it happened to, to open it; null for anything else. */
  readonly task: KinRecordKey | null;
}

/** A client's or project's history as lines: who did what, and to which task or contact. */
export function kinWorkTimeline(
  items: ReadonlyArray<KinWorkHistoryItem>,
  names: KinWorkNames,
  now: Date,
  own: KinRecordKey,
): ReadonlyArray<KinWorkTimelineLine> {
  return items.map((item) => ({
    key: String(item.seq),
    when: formatKinTime(new Date(item.at), now),
    text: kinWorkChangeText(
      item,
      names,
      now,
      item.record.list === "milestones" || item.record.list === "goals" ? "work" : item.record.list,
    ),
    about: item.record.key === own ? null : item.record.title,
    task: item.record.list === "work" || item.record.list === "milestones" ? item.record.key : null,
  }));
}

/** "today", "1 day", "9 days": how long something has waited. */
function waited(since: string, now: Date): string {
  const days = Math.floor((now.getTime() - new Date(since).getTime()) / DAY_MS);
  return !Number.isFinite(days) || days < 1 ? "since today" : `for ${kinCount(days, "day")}`;
}

export interface KinProjectPageView {
  readonly key: KinRecordKey;
  /** Whether it offers making anything new under it: not while Clients is off. */
  readonly adds: boolean;
  readonly rev: number;
  readonly ref: KinWorkRef;
  readonly name: string;
  readonly party: KinWorkRef | null;
  readonly state: KinProjectState;
  /** "Done" or "Dropped"; null while it is under way. */
  readonly closed: string | null;
  readonly health: KinHealthView | null;
  /** Why the health is what it is, a sentence each. */
  readonly why: ReadonlyArray<string>;
  /** "Target Fri 14 Nov", or "No target date". */
  readonly target: string;
  /** Its all-day target as `YYYY-MM-DD`, for the form. */
  readonly targetDay: string | null;
  /** "Led by Tech lead"; null when the owner leads it. */
  readonly ledBy: string | null;
  /** Who leads it, by name ("You" for the viewer), and their person when a person does. */
  readonly lead: { readonly name: string; readonly personId: KinPersonId | null };
  readonly privacy: KinWorkPrivacy;
  readonly blocked: ReadonlyArray<{
    readonly key: KinRecordKey;
    readonly title: string;
    /** "Waiting on Mira for 9 days". */
    readonly line: string;
  }>;
  /** Past the first few, how many wait in all: the row that opens them in Tasks. */
  readonly blockedMore: string | null;
  readonly nextDue: KinWorkRowView | null;
  readonly pullRequests: ReadonlyArray<{
    readonly key: string;
    /** The pull request as people say it, by its number. */
    readonly label: string;
    readonly title: string;
    readonly href: string | null;
    readonly task: KinRecordKey;
  }>;
  readonly changed: ReadonlyArray<KinWorkTimelineLine>;
  /** "and 12 more"; null when the week is shown whole. */
  readonly changedMore: string | null;
  readonly repos: ReadonlyArray<string>;
  readonly notes: string | null;
  /** "Fixed price · ₹6,00,000 · 18 Nov to 1 Mar"; null when none of it is set. */
  readonly terms: string | null;
  readonly milestones: ReadonlyArray<KinMilestoneView>;
  readonly people: ReadonlyArray<{
    readonly key: string;
    readonly who: KinWorkPrincipal;
    readonly name: string;
    readonly avatar: KinAvatarView;
    /** "Lead · 3 open, 1 late". */
    readonly line: string;
    /** On it by name, not by leading it or holding a task in it: theirs to take off. */
    readonly member: boolean;
    /** On it by name or by leading it, so not offered under Add people. */
    readonly onIt: boolean;
    /** Leads it: the row that changes the lead. */
    readonly lead: boolean;
  }>;
  /** This reader may put people on it and take them off (the host's `can`). */
  readonly changesPeople: boolean;
  readonly meetings: ReadonlyArray<KinWorkRowView>;
  readonly specChanged: ReadonlyArray<{
    readonly key: KinRecordKey;
    readonly title: string;
    /** "Lumen spec · checkout section changed", or "… was removed". */
    readonly line: string;
    readonly doc: KinRecordKey;
  }>;
  /** Quoted, invoiced, received, unpaid, each per currency; empty when nothing is filed here. */
  readonly money: ReadonlyArray<{ readonly label: string; readonly value: string }>;
  /** "Campaign" for a campaign, said beside its lead; null for an ordinary project. */
  readonly kind: string | null;
  /** A campaign's audience tag. */
  readonly audience: string | null;
  /** "3 of 23 done" and its share, dropped tasks left out; null with no tasks. */
  readonly progress: { readonly line: string; readonly share: number } | null;
  /** The first milestone not yet done or dropped, as Next shows it. */
  readonly nextMilestone: KinMilestoneView | null;
  /** Money as one folded row: "Client owes €9,625" when owed, else value and "nothing owed now". */
  readonly moneyLine: { readonly text: string; readonly owed: boolean } | null;
  /** Its open tasks by the host's count, what "All N open tasks" says. */
  readonly openTasks: number;
  /** "27 done and dropped" with "25 done · 2 dropped"; null when none are. */
  readonly closedTasks: { readonly label: string; readonly detail: string } | null;
}

export interface KinMilestoneView {
  readonly key: KinRecordKey;
  readonly title: string;
  /** "3 of 8 done · due Fri 20 Nov". */
  readonly line: string;
  /** Done share, 0 to 1. */
  readonly progress: number;
  readonly tone: "late" | "at_risk" | "done" | null;
  /** "Late", "At risk" or "Done". */
  readonly badge: string | null;
  /** The first not done or dropped: the one Next shows. */
  readonly next: boolean;
}

const BILLING: Record<string, string> = {
  fixed: "Fixed price",
  hourly: "Hourly",
  retainer: "Retainer",
};
/** "1 Dec" for a `YYYY-MM-DD` day, read as that calendar day wherever the viewer is. */
const dayText = (day: string) =>
  formatKinWhen(new Date(`${day}T12:00:00Z`), "date", { zone: "UTC" });

/** A form's day as words ("Dec 1, 2026"), never a numeric date read two ways. */
export const kinFormDayText = (day: string) =>
  formatKinWhen(new Date(`${day}T12:00:00Z`), "dateYear", { zone: "UTC" });

function projectTerms(project: KinProjectPage["project"], target: string | null): string | null {
  const parts = [
    project.billing === undefined || project.billing === null ? null : BILLING[project.billing],
    project.value === undefined || project.value === null
      ? null
      : `${kinMoneyText(project.value)}${project.billing === "retainer" ? " a period" : ""}`,
    project.startsOn === undefined || project.startsOn === null
      ? null
      : target === null
        ? `From ${dayText(project.startsOn)}`
        : `${dayText(project.startsOn)} to ${target}`,
    project.renewsOn === undefined || project.renewsOn === null
      ? null
      : `Renews ${dayText(project.renewsOn)}`,
  ].filter((part) => part !== null && part !== undefined);
  return parts.length === 0 ? null : parts.join(" · ");
}

function kinMilestoneView(
  milestone: NonNullable<KinProjectPage["milestones"]>[number],
  names: KinWorkNames,
  now: Date,
): KinMilestoneView {
  const due = kinWorkDueText(milestone, names, now);
  const tone =
    milestone.state === "done"
      ? "done"
      : milestone.late
        ? "late"
        : milestone.atRisk
          ? "at_risk"
          : null;
  return {
    key: milestone.key,
    title: milestone.title,
    line: [
      milestone.total === 0 ? "No tasks yet" : `${milestone.done} of ${milestone.total} done`,
      due === null ? null : `due ${due}`,
      milestone.state === "dropped" ? "dropped" : null,
    ]
      .filter((part) => part !== null)
      .join(" · "),
    progress: milestone.total === 0 ? 0 : milestone.done / milestone.total,
    tone,
    badge:
      tone === "done" ? "Done" : tone === "late" ? "Late" : tone === "at_risk" ? "At risk" : null,
    next: false,
  };
}

/** The money a project's page folds into one row, from the same sums its rows show. */
function projectMoneyLine(
  money: KinProjectPage["money"],
): { readonly text: string; readonly owed: boolean } | null {
  if (money === undefined) return null;
  const sums = (list: ReadonlyArray<KinMoney>) =>
    list.filter((one) => one.minor !== 0).map((one) => kinMoneyText(one));
  const owed = sums(money.unpaid);
  if (owed.length > 0) return { text: `Client owes ${owed.join(" + ")}`, owed: true };
  const value = sums(money.quoted);
  if (value.length === 0 && sums(money.invoiced).length === 0) return null;
  return {
    text: [value.length === 0 ? null : `${value.join(" + ")} value`, KIN_PROJECTS.nothingOwed]
      .filter((part) => part !== null)
      .join(" · "),
    owed: false,
  };
}

/** How many waiting tasks a project page lists before one row opens the rest in Tasks. */
const PROJECT_BLOCKED_SHOWN = 5;

export function kinProjectPageView(
  page: KinProjectPage,
  names: KinWorkNames,
  now: Date,
  /** The company's sections: with Invoices and quotes off, the money it took leaves the page. */
  shell?: KinShell | null,
): KinProjectPageView {
  const { project, counts } = page;
  const invoices = kinSectionOn(shell, "invoices");
  const ref = { key: project.key, title: project.name };
  const because = project.healthBecause;
  const client = project.party?.title ?? "the client";
  const why =
    project.health === null
      ? []
      : [
          because.targetPassed ? "The target date has passed." : null,
          because.late > 0
            ? `${kinCount(because.late, "task")} ${because.late === 1 ? "is" : "are"} late.`
            : null,
          because.waitingOverAWeek > 0
            ? `${kinCount(because.waitingOverAWeek, "task")} ${because.waitingOverAWeek === 1 ? "has" : "have"} waited more than a week.`
            : null,
          invoices && (because.overdueInvoices ?? 0) > 0
            ? `${kinCount(because.overdueInvoices!, "invoice")} for this project ${because.overdueInvoices === 1 ? "is" : "are"} overdue.`
            : null,
          because.noContact === undefined
            ? null
            : because.noContact.lastContactAt === null
              ? `No contact recorded with ${client}.`
              : `No contact with ${client} for ${kinCount(because.noContact.days, "day")}.`,
        ].filter((part) => part !== null);
  const target = kinWorkDueText(
    { dueAt: project.targetAt, dueAllDay: project.targetAllDay },
    names,
    now,
  );
  const ledBy = kinWorkName(project.owner, names);
  const notes = project.notes.trim();
  const more = page.changedThisWeek.total - page.changedThisWeek.items.length;
  const nextAt = (page.milestones ?? []).findIndex(
    (one) => one.state !== "done" && one.state !== "dropped",
  );
  const milestones = (page.milestones ?? []).map((one, at) => ({
    ...kinMilestoneView(one, names, now),
    next: at === nextAt,
  }));
  const counted = counts.open + counts.doing + counts.waiting + counts.done;
  const closedTasks = counts.done + counts.dropped;
  return {
    key: project.key,
    rev: project.rev,
    ref,
    name: project.name,
    adds: kinSectionOn(shell, "clients"),
    party: project.party === null ? null : { key: project.party.key, title: project.party.title },
    kind: project.campaign === true ? KIN_MARKETING.campaign : null,
    audience: project.audience ?? null,
    state: project.state,
    closed: PROJECT_CLOSED[project.state],
    health: project.health === null ? null : HEALTH[project.health],
    why:
      why.length === 0 && project.health !== null
        ? // Its Blocked section lists what waits on someone, so "stuck" would contradict it.
          [page.blocked.length === 0 ? "Nothing is late or stuck." : "Nothing is late."]
        : why,
    target: target === null ? KIN_PROJECTS.noTarget : `Target ${target}`,
    targetDay: kinWorkAllDay(project.targetAt, project.targetAllDay, names),
    ledBy: ledBy === "You" ? null : `Led by ${ledBy}`,
    lead: {
      name: ledBy,
      personId: project.owner._tag === "person" ? project.owner.personId : null,
    },
    privacy: project.sensitiveInherited
      ? kinWorkPrivacy({
          sensitive: project.sensitive,
          inherited: true,
          because: project.party?.title ?? "its client",
        })
      : {
          private: project.sensitive,
          inherited: false,
          note: project.sensitive ? KIN_PROJECTS.privateOn : KIN_PROJECTS.privateOff,
        },
    progress:
      counted === 0
        ? null
        : { line: `${counts.done} of ${counted} done`, share: counts.done / counted },
    nextMilestone: milestones.find((one) => one.next) ?? null,
    moneyLine: invoices ? projectMoneyLine(page.money) : null,
    openTasks: counts.open + counts.doing + counts.waiting,
    closedTasks:
      closedTasks === 0
        ? null
        : {
            label: KIN_PROJECTS.doneAndDropped(closedTasks),
            detail: [
              `${counts.done} done`,
              counts.dropped === 0 ? null : `${counts.dropped} dropped`,
            ]
              .filter((part) => part !== null)
              .join(" · "),
          },
    blocked: page.blocked.slice(0, PROJECT_BLOCKED_SHOWN).map((row) => ({
      key: row.record.key,
      title: row.record.title,
      line: [
        row.on === null
          ? "Waiting"
          : `Waiting on ${row.on._tag === "party" ? row.on.title : kinWorkName(row.on, names, "you")}`,
        waited(row.since, now),
      ].join(" "),
    })),
    // The host's count of what waits is of the same tasks its list is cut from.
    blockedMore:
      Math.max(counts.waiting, page.blocked.length) > PROJECT_BLOCKED_SHOWN
        ? KIN_PROJECTS.allWaiting(Math.max(counts.waiting, page.blocked.length))
        : null,
    nextDue:
      page.nextDue === null
        ? null
        : kinWorkRow(page.nextDue, names, now, { party: null, project: ref }),
    pullRequests: page.pullRequests.map((pull) => ({
      key: pull.url,
      label: `PR #${pull.number}`,
      title: pull.record.title,
      href: kinLinkToOpen(pull.url),
      task: pull.record.key,
    })),
    changed: kinWorkTimeline(page.changedThisWeek.items, names, now, project.key),
    changedMore: more > 0 ? `and ${more} more` : null,
    repos: project.repos,
    notes: notes === "" ? null : notes,
    terms: projectTerms(project, target),
    milestones,
    changesPeople: page.can?.people === true,
    people: (page.people ?? []).map((one) => ({
      key: kinWorkPrincipalKey(one.who),
      who: one.who,
      name: kinWorkName(one.who, names),
      avatar: kinWorkAvatar(one.who),
      member: one.member && !one.lead,
      onIt: one.member || one.lead,
      lead: one.lead,
      line: [
        one.lead ? "Lead" : one.member ? "Member" : null,
        one.open === 0
          ? "nothing open"
          : `${one.open} open${one.late > 0 ? `, ${one.late} late` : ""}`,
      ]
        .filter((part) => part !== null)
        .join(" · "),
    })),
    meetings: (page.meetings ?? []).map((one) =>
      kinWorkRow(one, names, now, { party: null, project: ref }),
    ),
    specChanged: (page.specChanged ?? []).map((one) => ({
      key: one.record.key,
      title: one.record.title,
      line: `${one.doc.title} · ${one.section} section ${one.gone ? "was removed" : "changed"}`,
      doc: one.doc.key,
    })),
    money:
      page.money === undefined || !invoices
        ? []
        : (
            [
              ["Value", page.money.quoted],
              ["Invoiced", page.money.invoiced],
              ["Received", page.money.received],
              ["Client owes", page.money.unpaid],
            ] as const
          ).flatMap(([label, sums]) =>
            // Owed shows only when something is: a zero row says nothing.
            sums.length === 0 || (label === "Client owes" && sums.every((one) => one.minor === 0))
              ? []
              : [{ label, value: sums.map((money) => kinMoneyText(money)).join(" + ") }],
          ),
  };
}

/** What a project page asks for its first open tasks: the same filter "All N open tasks" opens. */
export const kinProjectTasksQuery = (orgId: KinOrgId, project: KinRecordKey, cap: number) => ({
  orgId,
  project,
  open: true,
  limit: cap,
});

/**
 * The open tasks a project page draws, and the row past them. The count is the read's own total
 * when it has one, so the row says what the list it opens will hold.
 */
export function kinProjectTasks<R>(
  read: { readonly records: ReadonlyArray<R>; readonly total: number } | null,
  openTasks: number,
): {
  readonly records: ReadonlyArray<R>;
  readonly open: number;
  /** "All 33 open tasks"; null when every open task is shown. */
  readonly all: string | null;
} {
  const records = read?.records ?? [];
  const open = read?.total ?? openTasks;
  return {
    records,
    open,
    all: read === null || open <= records.length ? null : KIN_PROJECTS.allOpenTasks(open),
  };
}

/** A project's people as its page draws them: `cap` of them until the row that opens the rest. */
export function kinProjectPeopleFold<R>(
  rows: ReadonlyArray<R>,
  cap: number,
  open: boolean,
): { readonly rows: ReadonlyArray<R>; readonly toggle: string | null } {
  if (rows.length <= cap) return { rows, toggle: null };
  return open
    ? { rows, toggle: KIN_PROJECT_PEOPLE.fewerPeople }
    : { rows: rows.slice(0, cap), toggle: KIN_PROJECT_PEOPLE.morePeople(rows.length - cap) };
}

/** Every key a project page shows something of. Its other tasks are asked about, not held. */
export const kinProjectPageKeys = (page: KinProjectPage): ReadonlySet<string> =>
  new Set([
    page.project.key,
    ...(page.project.party === null ? [] : [page.project.party.key]),
    ...page.blocked.map((row) => row.record.key),
    ...(page.nextDue === null ? [] : [page.nextDue.key]),
    ...page.pullRequests.map((pull) => pull.record.key),
    ...page.changedThisWeek.items.map((item) => item.record.key),
    ...(page.milestones ?? []).map((one) => one.key),
    ...(page.meetings ?? []).map((one) => one.key),
    ...(page.specChanged ?? []).map((one) => one.record.key),
    // A campaign counts every client, contact and deal the reader sees, wherever it is.
    ...(page.results === undefined ? [] : ["C-*", "CT-*", "DL-*"]),
  ]);

/**
 * What a new task may be put under for this viewer, as the host's `teamRule` takes it: anything
 * for the owner level; for a teammate the projects they lead, and the clients they see once their
 * Clients switch is on. Before the host has said (`me` null), or a host that sends no `leads`,
 * offers all and lets the host refuse.
 */
export function kinNewTaskChoices<C, P extends { readonly key: KinRecordKey }>(
  choices: { readonly clients: ReadonlyArray<C>; readonly projects: ReadonlyArray<P> },
  me: Pick<KinAccessMeResult, "access" | "leads" | "places"> | null,
): { readonly clients: ReadonlyArray<C>; readonly projects: ReadonlyArray<P> } {
  const led = kinTaskProjectsAllowed(me);
  if (me === null || led === null) return choices;
  return {
    // With Clients on, a teammate sets any client they see on their own task.
    clients: me.places?.clients === true ? choices.clients : [],
    projects: choices.projects.filter((project) => led.has(project.key)),
  };
}

/**
 * The projects this viewer may put a task in, by key: a teammate's are the ones they lead. Null
 * where there is no such limit, or the host hasn't said (`kinNewTaskChoices`).
 */
export function kinTaskProjectsAllowed(
  me: Pick<KinAccessMeResult, "access" | "leads"> | null,
): ReadonlySet<string> | null {
  if (me === null || kinOwnerLevel(me.access) || me.leads === undefined) return null;
  return new Set(me.leads.map((project) => project.key));
}

/** A client or project as a filter, a form or a picker holds it. */
export const kinWorkRefOf = (row: {
  readonly key: KinRecordKey;
  readonly name: string;
}): KinWorkRef => ({ key: row.key, title: row.name });

/** Each project's client by project key, for "Client stays" on a moved task (`kinWorkClientStays`). */
export const kinProjectClients = (
  rows: ReadonlyArray<Pick<KinProjectRow, "key" | "party">>,
): ReadonlyMap<string, string | null> =>
  new Map(rows.map((row) => [row.key, row.party?.key ?? null]));

// Short forms: each asks its few things first and folds the rest under "More".

export const KIN_SHORT_FORMS = {
  more: "More",
  addAnother: "Add another",
  added: (title: string) => `Added “${title}”. Type the next one.`,
  aboutHowMuch: "About how much?",
  aboutHowMuchHint: "Fill it in and the deal is made with the client.",
} as const;

/** Each form's fields in the order shown: `first` always, `more` under the fold, by label. */
const SHORT_FORM_FIELDS = {
  task: {
    first: ["title", "owner", "due"],
    more: {
      repeat: "repeats",
      with: "with",
      client: "client",
      project: "project",
      notes: "notes",
    },
  },
  party: {
    first: ["name", "contact", "value"],
    more: {
      kind: "prospect, client or vendor",
      source: "where they came from",
      tags: "tags",
      role: "their role",
      terms: "terms",
      address: "address",
      tax: "tax details",
      notes: "notes",
      private: "who sees it",
    },
  },
  deal: {
    first: ["client", "what", "value", "next"],
    more: {
      expected: "expected",
      stage: "stage",
      keeper: "who looks after it",
      source: "where it came from",
    },
  },
  touch: {
    first: ["kind", "note"],
    more: { when: "when", next: "next step" },
  },
} as const;

type ShortForms = typeof SHORT_FORM_FIELDS;
export type KinShortForm = keyof ShortForms;
export type KinShortFormField<F extends KinShortForm> =
  | ShortForms[F]["first"][number]
  | (keyof ShortForms[F]["more"] & string);

export interface KinShortFormFold<F extends KinShortForm> {
  readonly first: ReadonlyArray<KinShortFormField<F>>;
  readonly more: ReadonlyArray<KinShortFormField<F>>;
  /** "Repeats, client, project and notes"; null when nothing is folded. */
  readonly moreLine: string | null;
}

/**
 * What a short form shows, in order. A folded field the form can't offer here is `absent`; one that
 * already holds something when the form opens (a client it started from) is `held`, and is shown.
 */
export function kinShortFormFold<F extends KinShortForm>(
  form: F,
  options: {
    readonly absent?: ReadonlyArray<KinShortFormField<F>>;
    readonly held?: ReadonlyArray<KinShortFormField<F>>;
  } = {},
): KinShortFormFold<F> {
  const fields = SHORT_FORM_FIELDS[form];
  const labels: Readonly<Record<string, string>> = fields.more;
  const absent = new Set<string>(options.absent ?? []);
  const held = new Set<string>(options.held ?? []);
  const folded = Object.keys(labels).filter((field) => !absent.has(field));
  const first = [
    ...fields.first.filter((field) => !absent.has(field)),
    ...folded.filter((field) => held.has(field)),
  ] as ReadonlyArray<KinShortFormField<F>>;
  const more = folded.filter((field) => !held.has(field));
  const names = more.map((field) => labels[field]!);
  const line =
    names.length === 0
      ? null
      : names.length === 1
        ? names[0]!
        : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  return {
    first,
    more: more as ReadonlyArray<KinShortFormField<F>>,
    moreLine: line === null ? null : line.charAt(0).toUpperCase() + line.slice(1),
  };
}

/** After "Add another": the next task keeps who, when and where, and starts with nothing typed. */
export const kinWorkDraftAnother = (draft: KinWorkDraft): KinWorkDraft => ({
  ...draft,
  title: "",
  notes: "",
});

/** A new client's deal from "About how much?": named as the client, at that amount. */
export const kinPartyFirstDeal = (name: string, value: KinMoney) => ({
  title: name.trim(),
  value,
});
