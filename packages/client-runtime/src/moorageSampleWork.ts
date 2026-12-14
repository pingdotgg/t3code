/* oxlint-disable t3code/no-untranslated-copy -- sample content, as a person would have typed it */
/**
 * Prototype stand-in for the server's Products, Projects and Work: made-up items, the same ones on
 * the web, desktop and phone, until the server keeps them.
 */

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
  readonly state: "proposed" | "accepted" | "in_progress" | "landed" | "done";
  readonly stateLabel: string;
  readonly area: string;
  /** p0 is the most urgent. */
  readonly priority: "p0" | "p1" | "p2" | "p3";
  readonly size: "s" | "m" | "l" | "xl";
  readonly hoursAgo: number;
  readonly detail: SampleDetail | null;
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
}

const STATE_LABEL: Record<WorkRow["state"], string> = {
  proposed: "Proposed",
  accepted: "Ready",
  in_progress: "In progress",
  landed: "Merged",
  done: "Done",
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
  return { number, kind, title, state, stateLabel, area, priority, size, hoursAgo, detail };
}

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
      ],
      acceptance: [
        "Given a trip, When its owner chooses Share, Then a link is copied and the trip says it is shared.",
        "Given a link made eight days ago, When somebody opens it, Then it says the link has ended.",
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
  ),
  item(119, "story", "done", "A trip keeps its own time zone", "planning", "p2", "m", 120),
  item(
    122,
    "story",
    "landed",
    "Photos are grouped by the day they were taken",
    "photos",
    "p2",
    "m",
    70,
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
  item(66, "bug", "in_progress", "Two uploads of one photo store it twice", "photos", "p1", "m", 6),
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
    slug: "wayfarer",
    name: "Wayfarer",
    areas: ["planning", "sharing", "photos", "operations"],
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
        items: APP_ITEMS,
        milestones: [
          {
            key: "share-a-trip",
            title: "Share a trip: links that end by themselves",
            outcome: "Anybody with a link sees the trip, and nobody does once the link has ended.",
            numbers: [128, 133, 119],
          },
          {
            key: "photos-never-lost",
            title: "Photos are never lost",
            outcome: "",
            numbers: [131, 122, 134],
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
        items: API_ITEMS,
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
