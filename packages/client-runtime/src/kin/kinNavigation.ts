/**
 * Kin's navigation, one model for web and phone: the five destinations, and what Settings (the
 * gear on Chats) holds for each person.
 */

import type { KinShell } from "@t3tools/contracts";

import { kinSectionName, kinSectionOn } from "./kinShell.ts";
import { KIN_RULES_COPY } from "./kinRules.ts";
import { KIN_WATCH_LOG_TITLE } from "./kinWatches.ts";

export type KinDestination = "chats" | "tasks" | "money" | "clients" | "docs";

const KIN_DESTINATION_NAMES: Readonly<Record<KinDestination, string>> = {
  chats: "Chats",
  tasks: "Tasks",
  money: "Money",
  clients: "Clients",
  docs: "Docs",
};

/** A destination's name as this company says it: Clients renamed reads "Patients". */
export const kinDestinationName = (
  destination: KinDestination,
  shell: KinShell | null | undefined,
): string =>
  destination === "clients" ? kinSectionName(shell, "clients") : KIN_DESTINATION_NAMES[destination];

/** Places the host has answered it won't show this viewer, which a grant can't tell apart. */
export interface KinPlacesRefused {
  readonly money: boolean;
  readonly clients: boolean;
  readonly docs: boolean;
}

/**
 * Chats, then Tasks when the viewer may read Work, then each place the host hasn't refused: every
 * one for the owner or a co-owner, for anyone else the ones the host says they reach, none until
 * it has. A place whose section the company turned off is gone for everyone. A destination the
 * viewer can't open is absent, never disabled.
 */
export function kinDestinations(input: {
  readonly work: boolean;
  readonly ownerLevel: boolean;
  readonly refused: KinPlacesRefused;
  readonly reaches: KinPlacesRefused | null;
  readonly shell?: KinShell | null | undefined;
}): ReadonlyArray<KinDestination> {
  if (!input.work) return ["chats"];
  const shown = (place: keyof KinPlacesRefused) =>
    (place === "docs" || kinSectionOn(input.shell, place)) &&
    !input.refused[place] &&
    (input.ownerLevel || input.reaches?.[place] === true);
  return [
    "chats",
    "tasks",
    ...(shown("money") ? (["money"] as const) : []),
    ...(shown("clients") ? (["clients"] as const) : []),
    ...(shown("docs") ? (["docs"] as const) : []),
  ];
}

/**
 * The dock to draw: the live one once the host has said who this is; until then the one this device
 * last drew, so a cold start offline keeps its places; Chats alone with neither. Each place still
 * reads live and says offline or loading, never refused, until the host answers.
 */
export function kinDockShown<Tab extends string = KinDestination>(input: {
  readonly live: ReadonlyArray<Tab> | null;
  readonly cached: ReadonlyArray<Tab> | null;
}): { readonly tabs: ReadonlyArray<Tab | "chats">; readonly known: boolean } {
  return { tabs: input.live ?? input.cached ?? ["chats"], known: input.live !== null };
}

/**
 * The tab to show for the one the person is in. Only the host taking that place away moves them
 * (`leave`: to Chats, for good); a place not known yet shows Chats meanwhile and comes back, and a
 * place appearing never opens itself.
 */
export function kinDockSelection<Tab extends string = KinDestination>(input: {
  readonly held: Tab;
  readonly tabs: ReadonlyArray<Tab>;
  readonly known: boolean;
}): { readonly shown: Tab | "chats"; readonly leave: boolean } {
  if (input.tabs.includes(input.held)) return { shown: input.held, leave: false };
  return { shown: "chats", leave: input.known };
}

/**
 * The web's rule for the place in its address, where the phone has `kinDockSelection`: it never
 * navigates. The page follows the host both ways where it is: its content while the place is this
 * person's, its refusal once the host has said it isn't, its own loading until the host has said.
 */
export function kinPlaceInPlace(input: {
  readonly held: KinDestination;
  readonly tabs: ReadonlyArray<KinDestination>;
  readonly known: boolean;
}): "shown" | "refused" | "pending" {
  if (input.tabs.includes(input.held)) return "shown";
  return input.known ? "refused" : "pending";
}

export type KinSettingsPage =
  | "profile"
  | "notifications"
  | "appearance"
  | "team"
  | "agents"
  | "check-ins"
  | "watches"
  | "connections"
  | "sections"
  | "deals"
  | "memory"
  | "rules"
  | "company"
  | "approvals"
  | "host"
  | "recommendations";

const KIN_SETTINGS_PAGES: ReadonlyArray<KinSettingsPage> = [
  "profile",
  "notifications",
  "appearance",
  "team",
  "agents",
  "check-ins",
  "watches",
  "connections",
  "sections",
  "deals",
  "memory",
  "rules",
  "company",
  "approvals",
  "host",
  "recommendations",
];

export const KIN_SETTINGS_PAGE_TITLES: Readonly<Record<KinSettingsPage, string>> = {
  profile: "Profile",
  notifications: "Notifications",
  appearance: "Appearance",
  team: "Team",
  agents: "Agents",
  "check-ins": "Check-ins",
  watches: KIN_WATCH_LOG_TITLE,
  connections: "Connections",
  sections: "Sections",
  deals: "Deals",
  memory: "Memory",
  rules: KIN_RULES_COPY.title,
  company: "Company details",
  approvals: "Approvals",
  host: "Kin's computer",
  recommendations: "Recommendations",
};

export type KinSettingsGroupId = "you" | "company" | "computer";

const KIN_SETTINGS_GROUP_TITLES: Readonly<Record<KinSettingsGroupId, string>> = {
  you: "You",
  company: "Company",
  computer: "This computer",
};

export interface KinSettingsGroup {
  readonly id: KinSettingsGroupId;
  readonly title: string;
  /** Kin's own pages. This computer has none: its rows are the app's own settings. */
  readonly pages: ReadonlyArray<KinSettingsPage>;
}

/**
 * What Settings holds for this person. Everyone has You; the owner and co-owners add Company; This
 * computer (the app's own settings) shows only where the session can open them. `notifications`
 * says whether this surface has Kin notifications to set; `recommendations` whether this is the
 * owner, who alone sees what Kin suggested; `rules` whether they may change the standing rules.
 */
export function kinSettingsGroups(input: {
  readonly ownerLevel: boolean;
  readonly computer: boolean;
  readonly notifications: boolean;
  readonly recommendations: boolean;
  /** The company's deal stages: the owner level changes them, a teammate with Clients on reads. */
  readonly deals?: boolean;
  /** The owner alone: `memorySaveRules.permissionAtom`. */
  readonly rules?: boolean;
}): ReadonlyArray<KinSettingsGroup> {
  const you: KinSettingsGroup = {
    id: "you",
    title: KIN_SETTINGS_GROUP_TITLES.you,
    pages: ["profile", ...(input.notifications ? (["notifications"] as const) : []), "appearance"],
  };
  // A teammate's What Kin checked holds the watches on their own things, or says there are none;
  // their Connections holds only their own mailbox.
  if (!input.ownerLevel)
    return [
      you,
      {
        id: "company",
        title: KIN_SETTINGS_GROUP_TITLES.company,
        pages: [...(input.deals === true ? (["deals"] as const) : []), "watches", "connections"],
      },
    ];
  return [
    you,
    {
      id: "company",
      title: KIN_SETTINGS_GROUP_TITLES.company,
      pages: [
        "team",
        "agents",
        "check-ins",
        "watches",
        "connections",
        "sections",
        "deals",
        "memory",
        ...(input.rules === true ? (["rules"] as const) : []),
        "company",
        "approvals",
        "host",
        ...(input.recommendations ? (["recommendations"] as const) : []),
      ],
    },
    ...(input.computer
      ? [{ id: "computer" as const, title: KIN_SETTINGS_GROUP_TITLES.computer, pages: [] }]
      : []),
  ];
}

/** A row on the phone's Settings, which keeps what is used in the day; web keeps every page. */
export type KinPhoneSettingsRow =
  | "profile"
  | "notifications"
  | "appearance"
  | "team"
  | "agents"
  | "rules"
  | "company"
  | "sections"
  | "deals"
  | "watches"
  | "mailRules"
  | "host"
  | "mailbox"
  | "stop";

/**
 * The phone's Settings rows above its briefs (You) and below them (Company): the same for an owner
 * and a co-owner, but for the standing rules, the owner's alone (`rules`); a teammate has You and
 * What Kin checked. Set-up pages live on the computer.
 */
export function kinPhoneSettingsRows(input: {
  readonly ownerLevel: boolean;
  readonly rules?: boolean;
}): {
  readonly you: ReadonlyArray<KinPhoneSettingsRow>;
  readonly company: ReadonlyArray<KinPhoneSettingsRow>;
} {
  return {
    you: ["profile", "notifications", "appearance", "mailbox"],
    company: input.ownerLevel
      ? [
          "team",
          "agents",
          ...(input.rules === true ? (["rules"] as const) : []),
          "company",
          "sections",
          "deals",
          "watches",
          "mailRules",
          "host",
          "stop",
        ]
      : ["watches"],
  };
}

/** Where the phone says what moved off it, written once so web and phone can both show it. */
export const KIN_SET_UP_ON_COMPUTER = {
  line: "Connections, memory, deal stages, the daily limit, brand and templates, and an agent's character and model are set up in Kin on your computer.",
  agents:
    "The model new agents start on, and agents on other providers, are set up in Kin on your computer.",
  checkInAdd:
    "New check-ins, what one is for, and removing one are set up in Kin on your computer.",
  githubApp: "Kin's GitHub App is created in Kin on your computer.",
} as const;

/** The phone's Notifications row opens the system's page for Kin; the row says so first. */
export const KIN_NOTIFICATIONS_OPENS = "Opens Kin's page in your phone's Settings.";

/** Who is in the Team room, said plainly on its details page; the company chat holds everyone. */
export const KIN_TEAM_ROOM_TEAMMATES = {
  title: "Teammates",
  notIn:
    "Teammates aren't in the Team room. It's where you and your agents talk things over. To talk with everyone, open the company chat to teammates.",
  companyOn: (agent: string) =>
    `Teammates aren't in the Team room. They talk with you and your agents in the company chat, where ${agent} answers.`,
} as const;

/** A Settings address this person may open; anything else lands on their profile. */
export function kinSettingsPageOf(
  raw: string | undefined,
  groups: ReadonlyArray<KinSettingsGroup>,
): KinSettingsPage {
  const page = KIN_SETTINGS_PAGES.find((one) => one === raw);
  return page !== undefined && groups.some((group) => group.pages.includes(page))
    ? page
    : "profile";
}

/** Where an old app Settings address for a Kin page now lives in Kin's Settings. */
export const KIN_SETTINGS_MOVED: Readonly<Record<string, KinSettingsPage>> = {
  company: "company",
  "check-ins": "check-ins",
  "kin-connections": "connections",
  approvals: "approvals",
  deals: "deals",
  sections: "sections",
};
