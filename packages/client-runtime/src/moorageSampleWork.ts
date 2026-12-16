/* oxlint-disable t3code/no-untranslated-copy -- sample content, as a person would have typed it */
/**
 * The shapes the Work, Milestone and Goal pages draw, and the made-up items a dev version's
 * examples put on its server (scripts/moorage-next/example-work.ts). The pages read the server's
 * own items, turned into these shapes by moorageWork.ts.
 */
import type { MoorageWorkItem, MoorageWorkThreadTie } from "@t3tools/contracts";

import {
  MOORAGE_NEXT_GOALS,
  MOORAGE_NEXT_ITEMS,
  MOORAGE_NEXT_MILESTONES,
} from "./moorageSampleMoorageNext.ts";
import { WAYFARER_GOALS, type Goal } from "./moorageSampleGoals.ts";
import { API_RECORDS, APP_RECORDS, type WorkRecord } from "./moorageSampleRecords.ts";

export type { Goal, GoalCheck, GoalEvent, GoalMeasure, GoalReading } from "./moorageSampleGoals.ts";
export type {
  Proof,
  RequirementLinks,
  SamplePicture,
  SpecLine,
  WorkEvent,
  WorkRecord,
  WorkTask,
} from "./moorageSampleRecords.ts";

export interface SampleDetail {
  readonly purpose: string;
  readonly problem: string;
  readonly requirements: ReadonlyArray<string>;
  readonly acceptance: ReadonlyArray<string>;
}

export interface WorkRow {
  readonly number: number;
  readonly kind: "epic" | "feature" | "story" | "bug";
  readonly title: string;
  readonly state:
    | "proposed"
    | "accepted"
    | "in_progress"
    | "landed"
    | "on_dev"
    | "released"
    | "done"
    | "rejected";
  readonly stateLabel: string;
  readonly area: string;
  /** p0 is the most urgent. */
  readonly priority: "p0" | "p1" | "p2" | "p3";
  /** Null until somebody sizes it. */
  readonly size: "s" | "m" | "l" | "xl" | null;
  readonly hoursAgo: number;
  /** Null until the item is read whole, or while nothing is written. */
  readonly detail: SampleDetail | null;
  readonly record: WorkRecord;
  /** The server's; send it back with a change. */
  readonly revision?: number;
  /** Counts every change to it on the server. */
  readonly touched?: number;
  /** The whole item as the server keeps it, once it was read. */
  readonly item?: MoorageWorkItem;
  /** The threads it is tied to, oldest first. */
  readonly threads?: ReadonlyArray<MoorageWorkThreadTie>;
}

export interface Milestone {
  /** Its number, which no other Goal, Milestone or item has. */
  readonly key: string;
  readonly title: string;
  readonly outcome: string;
  readonly numbers: ReadonlyArray<number>;
  readonly status?: "planned" | "active" | "closed";
  readonly version?: number;
}

export interface ProjectEntry {
  readonly slug: string;
  readonly name: string;
  readonly monogram: string;
  readonly product: string;
  readonly repository: string;
  readonly branch: string;
  readonly setup: string;
  readonly checks: string;
  readonly items: ReadonlyArray<WorkRow>;
  readonly milestones: ReadonlyArray<Milestone>;
  /** The server's; send it back with a change. */
  readonly revision: number;
}

export interface ProductEntry {
  /** Stays the same when the Product is renamed. */
  readonly slug: string;
  readonly name: string;
  readonly areas: ReadonlyArray<string>;
  readonly projects: ReadonlyArray<ProjectEntry>;
  readonly goals: ReadonlyArray<Goal>;
  readonly revision: number;
}

/** A Product of the made-up list, which the server's Products are joined to. */
export interface SampleProduct extends Omit<ProductEntry, "projects" | "revision"> {
  readonly projects: ReadonlyArray<Omit<ProjectEntry, "revision">>;
}

const STATE_LABEL: Record<WorkRow["state"], string> = {
  proposed: "Proposed",
  accepted: "Ready",
  in_progress: "In progress",
  landed: "Merged",
  on_dev: "On dev",
  released: "Released",
  done: "Done",
  rejected: "Rejected",
};

const OPEN_STATES: ReadonlySet<WorkRow["state"]> = new Set(["proposed", "accepted", "in_progress"]);

/** Not built yet. What is merged or released is past this, and still open until a person marks it Done. */
export const isOpenWork = (row: WorkRow) => OPEN_STATES.has(row.state);

function item(
  number: number,
  kind: WorkRow["kind"],
  state: WorkRow["state"],
  title: string,
  area: string,
  priority: WorkRow["priority"],
  size: WorkRow["size"],
  hoursAgo: number,
  detail: SampleDetail | null = null,
): WorkRow {
  const stateLabel = STATE_LABEL[state];
  return {
    number,
    kind,
    title,
    state,
    stateLabel,
    area,
    priority,
    size,
    hoursAgo,
    detail,
    record: {},
  };
}

const withRecords = (
  items: ReadonlyArray<WorkRow>,
  records: Readonly<Record<number, WorkRecord>>,
): ReadonlyArray<WorkRow> =>
  items.map((row) => ({ ...row, record: records[row.number] ?? row.record }));

const APP_ITEMS: ReadonlyArray<WorkRow> = [
  item(
    128,
    "story",
    "in_progress",
    "A trip can be shared with a link that stops working after a week",
    "sharing",
    "p1",
    "m",
    2,
    {
      purpose:
        "You send friends a link to your trip. They need no account, and the link stops by itself after a week.",
      problem:
        "Sharing a trip today means sending screenshots, which are out of date an hour later.",
      requirements: [
        "A link opens the trip read-only, without signing in.",
        "A link stops working seven days after it was made.",
        "The owner can switch a link off before that.",
        "The owner can choose how long a link works.",
      ],
      acceptance: [
        "Share copies a link to the trip.",
        "A link older than a week doesn’t open.",
        "A link you switch off shows nothing.",
      ],
    },
  ),
  item(
    131,
    "bug",
    "accepted",
    "Photos added offline are lost when the app closes before it reconnects",
    "photos",
    "p0",
    "s",
    5,
    {
      purpose: "A photo taken without a connection is never lost.",
      problem: "Photos wait in memory until the app reconnects. Closing the app first drops them.",
      requirements: ["Waiting photos are kept on the device until they are uploaded."],
      acceptance: [
        "Photos added offline still wait to upload after the app was closed.",
        "Each waiting photo is uploaded once when the connection returns.",
      ],
    },
  ),
  item(
    127,
    "story",
    "accepted",
    "The day view shows travel time between two places",
    "planning",
    "p2",
    "m",
    9,
    {
      purpose: "A day that cannot fit is visible before the trip starts.",
      problem: "People plan stops an hour apart that are two hours away from each other.",
      requirements: ["Travel time shows between two stops that both have a place."],
      acceptance: ["The travel time shows between two stops."],
    },
  ),
  item(
    133,
    "feature",
    "proposed",
    "Trips can be planned by several people at once",
    "sharing",
    "p1",
    "xl",
    20,
    {
      purpose: "Everybody on a trip can change it from their own phone.",
      problem: "One person types for the whole group, and the others wait.",
      requirements: [
        "Changes by two people never undo each other.",
        "A guest can add photos of their own.",
        "Everybody sees who changed what.",
      ],
      acceptance: [],
    },
  ),
  item(
    134,
    "story",
    "proposed",
    "Search finds a place by a photo's caption",
    "photos",
    "p3",
    "s",
    26,
  ),
  item(
    135,
    "bug",
    "proposed",
    "The map jumps back to the first stop after zooming",
    "planning",
    "p2",
    "s",
    31,
    {
      purpose: "The map stays where it was left.",
      problem: "Two seconds after zooming, the map moves back to the first stop of the day.",
      requirements: [],
      acceptance: ["The map stays where you zoomed."],
    },
  ),
  item(119, "story", "done", "A trip keeps its own time zone", "planning", "p2", "m", 120, {
    purpose: "Times in a trip are the times on the clocks there.",
    problem: "",
    requirements: [],
    acceptance: [],
  }),
  item(
    122,
    "story",
    "landed",
    "Photos are grouped by the day they were taken",
    "photos",
    "p2",
    "m",
    70,
    {
      purpose: "A day's photos are together, whoever took them.",
      problem: "Photos are in the order they were uploaded, which is nobody's order.",
      requirements: [],
      acceptance: ["Photos of two days are each under their own day."],
    },
  ),
  item(
    120,
    "feature",
    "accepted",
    "Trips can be shared with people who have no account",
    "sharing",
    "p1",
    "l",
    4,
    {
      purpose: "Anybody a traveller trusts can follow the trip.",
      problem: "People at home do not install an app to look at one trip.",
      requirements: [
        "A shared trip opens in a browser, without signing in.",
        "A link ends by itself.",
        "The map is part of a shared trip.",
        "A shared trip can be printed.",
      ],
      acceptance: [],
    },
  ),
  item(121, "story", "done", "A shared trip opens without signing in", "sharing", "p1", "m", 70, {
    purpose: "Opening a link shows the trip and nothing to fill in.",
    problem: "",
    requirements: [],
    acceptance: ["The link shows the trip in any browser."],
  }),
  item(
    123,
    "story",
    "proposed",
    "The owner sees when a shared link was opened",
    "sharing",
    "p2",
    "s",
    28,
    {
      purpose: "The owner knows whether a link arrived.",
      problem: "After sending a link, nothing says that anybody used it.",
      requirements: ["The trip says when its link was opened last."],
      acceptance: ["The owner sees when the link was last opened."],
    },
  ),
  item(124, "story", "accepted", "A shared trip shows the map", "sharing", "p2", "m", 50, {
    purpose: "People at home see where everybody is.",
    problem: "",
    requirements: [],
    acceptance: ["A shared trip shows its places on the map."],
  }),
  item(
    125,
    "story",
    "released",
    "A shared trip looks right on a small phone",
    "sharing",
    "p2",
    "s",
    30,
    {
      purpose: "Nothing is cut off on the smallest phone in use.",
      problem: "",
      requirements: [],
      acceptance: ["Every day can be read on a narrow phone."],
    },
  ),
  item(
    118,
    "story",
    "on_dev",
    "A shared trip can be copied as the start of a new one",
    "sharing",
    "p3",
    "s",
    18,
    {
      purpose: "A good trip is easy to do again.",
      problem: "",
      requirements: [],
      acceptance: ["A copied trip has its days and no photos."],
    },
  ),
  item(
    126,
    "story",
    "accepted",
    "A trip with a thousand photos opens in under a second",
    "photos",
    "p1",
    "m",
    12,
    {
      purpose: "A long trip opens as fast as a short one.",
      problem: "Every photo is read before the first day shows.",
      requirements: ["Only the photos on the screen are read."],
      acceptance: ["A trip with a thousand photos shows its first day within a second."],
    },
  ),
  item(
    110,
    "feature",
    "accepted",
    "Photos find their place in a trip by themselves",
    "photos",
    "p2",
    "l",
    62,
    {
      purpose: "Nobody sorts photos by hand.",
      problem: "After a trip there are hundreds of photos and no order.",
      requirements: [
        "A photo goes to the day it was taken.",
        "A photo without a place asks for one.",
      ],
      acceptance: [],
    },
  ),
  item(111, "story", "done", "A photo goes to the day it was taken", "photos", "p2", "m", 150),
  item(
    112,
    "story",
    "released",
    "A photo without a place asks where it was taken",
    "photos",
    "p2",
    "s",
    62,
    {
      purpose: "Every photo ends up on the map.",
      problem: "",
      requirements: [],
      acceptance: ["A photo without a place gets the stops of its day as suggestions."],
    },
  ),
  item(113, "story", "rejected", "Photos are sorted by who is in them", "photos", "p3", "l", 200),
  item(
    114,
    "bug",
    "done",
    "Photos taken around midnight go to the wrong day",
    "photos",
    "p2",
    "s",
    155,
  ),
  item(100, "feature", "done", "A trip works without a connection", "planning", "p1", "l", 330, {
    purpose: "A trip can be read and changed anywhere.",
    problem: "The app showed an empty page without a connection.",
    requirements: [
      "A trip opens without a connection.",
      "Changes made without a connection are sent later.",
    ],
    acceptance: [],
  }),
  item(101, "story", "done", "A trip opens without a connection", "planning", "p1", "m", 420, {
    purpose: "The whole trip is on the device.",
    problem: "",
    requirements: [],
    acceptance: ["Without a connection, all days of a trip still show."],
  }),
  item(
    102,
    "story",
    "done",
    "Changes made offline are sent when the connection returns",
    "planning",
    "p1",
    "m",
    335,
  ),
  item(
    136,
    "story",
    "proposed",
    "Two people can change the same day at once",
    "sharing",
    "p1",
    "l",
    19,
    {
      purpose: "Nobody waits for the phone.",
      problem: "",
      requirements: ["Changes to different stops are both kept."],
      acceptance: ["When two people change the same day, both see both changes."],
    },
  ),
  item(
    137,
    "story",
    "proposed",
    "Guests can add photos to a shared trip",
    "sharing",
    "p2",
    "m",
    19,
    {
      purpose: "The photos of everybody who was there are in one place.",
      problem: "",
      requirements: ["A guest sees and removes only photos of their own."],
      acceptance: ["A guest's photo shows on its day for the owner."],
    },
  ),
];

const API_ITEMS: ReadonlyArray<WorkRow> = [
  item(64, "story", "accepted", "Shared links are checked on the server", "sharing", "p1", "s", 3, {
    purpose: "An ended link shows nothing, whichever app opens it.",
    problem: "The app alone cannot be trusted to hide a trip whose link has ended.",
    requirements: ["The server refuses a link that ended or was switched off."],
    acceptance: ["For an ended link, the server says only that it has ended."],
  }),
  item(
    66,
    "bug",
    "in_progress",
    "Two uploads of one photo store it twice",
    "photos",
    "p1",
    "m",
    6,
    {
      purpose: "A photo is stored once, however often it is sent.",
      problem: "When the connection drops during an upload, the app sends the photo again.",
      requirements: [
        "A photo that is already in the trip is not stored again.",
        "Copies made so far are taken out.",
      ],
      acceptance: [
        "A photo that is sent twice shows once.",
        "A trip that has copies shows each photo once.",
      ],
    },
  ),
  item(
    67,
    "story",
    "proposed",
    "Backups are checked by restoring one every night",
    "operations",
    "p2",
    "l",
    48,
  ),
  // The same number as an item of the other Project, as two repositories can have.
  item(
    68,
    "story",
    "proposed",
    "Requests slower than a second are reported",
    "operations",
    "p3",
    "s",
    52,
  ),
];

export const SAMPLE_PRODUCTS: ReadonlyArray<SampleProduct> = [
  {
    slug: "moorage-next",
    name: "Moorage Next",
    areas: ["projects", "work", "runs", "checks", "apps"],
    goals: MOORAGE_NEXT_GOALS,
    projects: [
      {
        slug: "moorage-next",
        name: "Moorage Next",
        monogram: "MN",
        product: "Moorage Next",
        repository: "github.com/herki18/moorage-next",
        branch: "main",
        setup: "vp i",
        checks: "vp run check:changed",
        items: MOORAGE_NEXT_ITEMS.map((entry) => ({
          ...entry,
          stateLabel: STATE_LABEL[entry.state],
          hoursAgo: Math.min(...entry.record.events.map((event) => event.hoursAgo)),
        })),
        milestones: MOORAGE_NEXT_MILESTONES,
      },
    ],
  },
  {
    slug: "wayfarer",
    name: "Wayfarer",
    areas: ["planning", "sharing", "photos", "operations"],
    goals: WAYFARER_GOALS,
    projects: [
      {
        slug: "wayfarer-app",
        name: "Wayfarer App",
        monogram: "WA",
        product: "Wayfarer",
        repository: "github.com/example/wayfarer-app",
        branch: "main",
        setup: "pnpm install",
        checks: "pnpm check",
        items: withRecords(APP_ITEMS, APP_RECORDS),
        milestones: [
          {
            key: "141",
            title: "Share a trip: links that end by themselves",
            outcome: "Anybody with a link sees the trip, and nobody does once the link has ended.",
            numbers: [128, 133, 119, 118, 121, 123, 124, 125],
          },
          {
            key: "142",
            title: "Photos are never lost",
            outcome: "",
            numbers: [131, 122, 134, 111, 112, 113],
          },
        ],
      },
      {
        slug: "wayfarer-api",
        name: "Wayfarer API",
        monogram: "WP",
        product: "Wayfarer",
        repository: "github.com/example/wayfarer-api",
        branch: "main",
        setup: "pnpm install",
        checks: "pnpm check",
        items: withRecords(API_ITEMS, API_RECORDS),
        milestones: [
          {
            key: "143",
            title: "Safe sharing on the server",
            outcome: "",
            numbers: [64, 66],
          },
        ],
      },
    ],
  },
  {
    slug: "lantern",
    name: "Lantern",
    areas: ["reader"],
    goals: [],
    projects: [
      {
        slug: "lantern",
        name: "Lantern",
        monogram: "LN",
        product: "Lantern",
        repository: "github.com/example/lantern",
        branch: "main",
        setup: "pnpm install",
        checks: "pnpm test",
        items: [
          item(
            212,
            "story",
            "accepted",
            "A book opens on the page it was left on",
            "reader",
            "p1",
            "s",
            12,
          ),
          item(
            214,
            "bug",
            "proposed",
            "Night mode flashes white when a chapter changes",
            "reader",
            "p2",
            "s",
            40,
          ),
        ],
        milestones: [],
      },
    ],
  },
];

/** The scope over every Project. */
export const ALL_SCOPE = "all";

/** A whole Product as a scope, where a Project's slug also goes: no repository name starts with `~`. */
export const productScope = (product: Pick<ProductEntry, "slug">) => `~${product.slug}`;

/** What the breadcrumb (or the phone's title) shows: everything, a Product, or one Project of it. */
export interface WorkScope {
  readonly slug: string;
  /** Null under All. */
  readonly product: ProductEntry | null;
  /** Null under All and for a whole Product. */
  readonly project: ProjectEntry | null;
  readonly projects: ReadonlyArray<ProjectEntry>;
}

/** Undefined for a Project or Product that is gone, and for a Product with no Projects to show. */
export function findWorkScope(
  products: ReadonlyArray<ProductEntry>,
  slug: string,
): WorkScope | undefined {
  if (slug === ALL_SCOPE)
    return {
      slug,
      product: null,
      project: null,
      projects: products.flatMap((product) => product.projects),
    };
  for (const product of products) {
    if (slug === productScope(product))
      return product.projects.length === 0
        ? undefined
        : { slug, product, project: null, projects: product.projects };
    const project = product.projects.find((entry) => entry.slug === slug);
    if (project) return { slug, product, project, projects: [project] };
  }
  return undefined;
}
