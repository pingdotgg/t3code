/* oxlint-disable t3code/no-untranslated-copy -- sample content, as a person would have typed it */
/**
 * Prototype stand-in for the server's Products, Projects and Work: made-up items, the same ones on
 * the web, desktop and phone, until the server keeps them.
 */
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
} from "./moorageSampleRecords.ts";

export interface SampleDetail {
  readonly purpose: string;
  readonly problem: string;
  readonly requirements: ReadonlyArray<string>;
  readonly acceptance: ReadonlyArray<string>;
}

export interface WorkRow {
  readonly number: number;
  readonly kind: "feature" | "story" | "bug";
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
  readonly size: "s" | "m" | "l" | "xl";
  readonly hoursAgo: number;
  readonly detail: SampleDetail | null;
  readonly record: WorkRecord;
}

export interface Milestone {
  readonly key: string;
  readonly title: string;
  readonly outcome: string;
  readonly numbers: ReadonlyArray<number>;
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
}

export interface ProductEntry {
  /** Stays the same when the Product is renamed. */
  readonly slug: string;
  readonly name: string;
  readonly areas: ReadonlyArray<string>;
  readonly projects: ReadonlyArray<ProjectEntry>;
  readonly goals: ReadonlyArray<Goal>;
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
      purpose: "Friends see a trip without making an account, and old links stop by themselves.",
      problem:
        "Sharing a trip today means sending screenshots, which are out of date an hour later.",
      requirements: [
        "A link opens the trip read-only, without signing in.",
        "A link stops working seven days after it was made.",
        "The owner can switch a link off before that.",
        "The owner can choose how long a link works.",
      ],
      acceptance: [
        "Given a trip, When its owner chooses Share, Then a link is copied and the trip says it is shared.",
        "Given a link made eight days ago, When somebody opens it, Then it says that the link doesn't work.",
        "Given a link the owner switched off, When somebody opens it, Then it shows nothing of the trip.",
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
        "Given three photos added offline, When the app is closed and opened again, Then all three still wait to upload.",
        "Given waiting photos, When the connection returns, Then each is uploaded once.",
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
      acceptance: [
        "Given two stops with places, When the day opens, Then the travel time shows between them.",
      ],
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
      acceptance: [
        "Given a day with three stops, When a person zooms to the third, Then the map stays there.",
      ],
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
      acceptance: [
        "Given photos of two days, When the trip opens, Then each photo is under its own day.",
      ],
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
    acceptance: ["Given a link, When somebody opens it in a browser, Then the trip shows."],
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
      acceptance: [
        "Given a link somebody opened, When the owner looks at the trip, Then it says when that was.",
      ],
    },
  ),
  item(124, "story", "accepted", "A shared trip shows the map", "sharing", "p2", "m", 50, {
    purpose: "People at home see where everybody is.",
    problem: "",
    requirements: [],
    acceptance: [
      "Given a shared trip with places, When somebody opens it, Then the map shows them.",
    ],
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
      acceptance: [
        "Given a shared trip, When it opens on a narrow phone, Then every day can be read.",
      ],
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
      acceptance: ["Given a trip, When it is copied, Then the copy has its days and no photos."],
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
      acceptance: [
        "Given a trip with a thousand photos, When it opens, Then its first day shows within a second.",
      ],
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
      acceptance: [
        "Given a photo without a place, When it is added, Then the app suggests the stops of that day.",
      ],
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
    acceptance: ["Given no connection, When a trip is opened, Then all its days show."],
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
      acceptance: [
        "Given two people on one day, When each moves another stop, Then both see both changes.",
      ],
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
      acceptance: [
        "Given a shared trip, When a guest adds a photo, Then the owner sees it on its day.",
      ],
    },
  ),
];

const API_ITEMS: ReadonlyArray<WorkRow> = [
  item(64, "story", "accepted", "Shared links are checked on the server", "sharing", "p1", "s", 3, {
    purpose: "An ended link shows nothing, whichever app opens it.",
    problem: "The app alone cannot be trusted to hide a trip whose link has ended.",
    requirements: ["The server refuses a link that ended or was switched off."],
    acceptance: [
      "Given an ended link, When the server is asked for its trip, Then it answers that the link has ended and nothing else.",
    ],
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
        "Given a photo that was uploaded, When it is sent again, Then the trip still shows it once.",
        "Given a trip with copies, When it opens, Then each photo shows once.",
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
    128,
    "story",
    "proposed",
    "Requests slower than a second are reported",
    "operations",
    "p3",
    "s",
    52,
  ),
];

export const PRODUCTS: ReadonlyArray<ProductEntry> = [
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
            key: "share-a-trip",
            title: "Share a trip: links that end by themselves",
            outcome: "Anybody with a link sees the trip, and nobody does once the link has ended.",
            numbers: [128, 133, 119, 118, 121, 123, 124, 125],
          },
          {
            key: "photos-never-lost",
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
            key: "safe-sharing",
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
            12,
            "story",
            "accepted",
            "A book opens on the page it was left on",
            "reader",
            "p1",
            "s",
            12,
          ),
          item(
            14,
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
