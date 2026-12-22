/** About what the command palette shows before it scrolls. */
export const VISIBLE_ROWS = 5;

export interface SearchThread {
  readonly title: string;
  readonly project: string;
  /** What the user wrote in it, oldest first. */
  readonly messages?: ReadonlyArray<string>;
  readonly daysAgo?: number;
  /** The machine it runs on, which search also matches when there are several. */
  readonly machine?: string;
  /** The thread the user searches from. */
  readonly open?: boolean;
}

export interface SearchCase {
  readonly id: string;
  /** `bad` reproduces a miss; `guard` protects an order that is right. */
  readonly kind: "bad" | "guard";
  readonly source: string;
  readonly query: string;
  readonly threads: ReadonlyArray<SearchThread>;
  readonly expect: {
    /** The thread the user is looking for. */
    readonly thread: string;
    /** It is one of the first this many rows. */
    readonly within: number;
    /** It is listed above this thread. */
    readonly above?: string;
  };
}

const inProject = (project: string, titles: ReadonlyArray<string>): SearchThread[] =>
  titles.map((title, index) => ({ title, project, daysAgo: index }));

const dashboardThreads = inProject("acmelytics", [
  "Default model visibility",
  "Flash model data",
  "Add launch chart support",
  "Replace colors in defaults",
  "Fix favicon detection",
  "Overhaul URL state",
]);

export const cases: ReadonlyArray<SearchCase> = [
  {
    id: "mention-of-a-project",
    kind: "bad",
    source:
      "Maintainer report, 2026-12-21: a thread that mentioned a project was below every thread in that project, out of view in the palette.",
    query: "acmelytics",
    threads: [
      ...dashboardThreads,
      {
        title: "Model rollout",
        project: "ops",
        daysAgo: 1,
        messages: [
          "Get ready for the launch tomorrow. Update Acmelytics to include the new models as defaults on the homepage.",
        ],
      },
    ],
    expect: { thread: "Model rollout", within: VISIBLE_ROWS },
  },
  {
    id: "mention-of-a-project-while-typing",
    kind: "bad",
    source: "The same report: results show from the first few letters.",
    query: "acmelyt",
    threads: [
      ...dashboardThreads,
      {
        title: "Model rollout",
        project: "ops",
        daysAgo: 1,
        messages: ["Update Acmelytics to include the new models."],
      },
    ],
    expect: { thread: "Model rollout", within: VISIBLE_ROWS },
  },
  {
    id: "searching-from-a-thread-that-mentions-it-too",
    kind: "bad",
    source: "The same report was typed in a thread that also held the word.",
    query: "acmelytics",
    threads: [
      ...dashboardThreads,
      {
        title: "Model rollout",
        project: "ops",
        daysAgo: 1,
        messages: ["Update Acmelytics to include the new models."],
      },
      {
        title: "Search is worse",
        project: "app",
        open: true,
        messages: ["I search for acmelytics and nothing shows.", "Try acmelytics yourself."],
      },
    ],
    expect: { thread: "Model rollout", within: VISIBLE_ROWS },
  },
  {
    id: "project-thread-mentions-it-too",
    kind: "bad",
    source: "Review of #62632: a project's own thread that says its name must not use up the row.",
    query: "acmelytics",
    threads: [
      ...dashboardThreads,
      {
        title: "Homepage defaults",
        project: "acmelytics",
        messages: [
          "Check the acmelytics homepage.",
          "Does acmelytics load?",
          "acmelytics is slow.",
        ],
      },
      {
        title: "Model rollout",
        project: "ops",
        daysAgo: 1,
        messages: ["Update Acmelytics to include the new models."],
      },
    ],
    expect: { thread: "Model rollout", within: VISIBLE_ROWS },
  },
  {
    id: "title-a-typo-away-from-the-project",
    kind: "bad",
    source: "Review of #62632: a title close to the word must not cost the best match its row.",
    query: "redis",
    threads: [
      ...inProject("redis", ["Fix login", "Speed up checkout", "Rename billing"]),
      { title: "Redis latency", project: "ops", daysAgo: 1 },
      {
        title: "Redesign cache settings",
        project: "ops",
        daysAgo: 1,
        messages: ["Move the cache to Redis.", "Is Redis up?"],
      },
      {
        title: "Launch notes",
        project: "ops",
        daysAgo: 1,
        messages: ["We should redistribute tasks before launch."],
      },
    ],
    expect: { thread: "Redesign cache settings", within: 3, above: "Launch notes" },
  },
  {
    id: "mention-of-a-machine",
    kind: "bad",
    source: "The same report: a machine's name matches every thread on it, as a project's does.",
    query: "beebox",
    threads: [
      ...inProject("acme", [
        "Fix login redirect",
        "Speed up checkout",
        "Rename the billing page",
        "Add export button",
        "Upgrade the database",
        "Trim the bundle",
      ]).map((thread) => ({ ...thread, machine: "BeeBox" })),
      {
        title: "Out of memory again",
        project: "ops",
        machine: "MacBook",
        daysAgo: 3,
        messages: ["BeeBox ran out of memory twice today, find out what is using it."],
      },
    ],
    expect: { thread: "Out of memory again", within: VISIBLE_ROWS },
  },
  {
    id: "project-threads-stay-in-view",
    kind: "guard",
    source: "Overcorrection: many mentions elsewhere must not push out the project's own threads.",
    query: "acmelytics",
    threads: [
      ...dashboardThreads,
      ...Array.from({ length: 12 }, (_, index) => ({
        title: `Weekly review ${index + 1}`,
        project: "ops",
        daysAgo: index,
        messages: ["Check the Acmelytics numbers and write them down."],
      })),
    ],
    expect: { thread: "Default model visibility", within: 4 },
  },
  {
    id: "weak-titles-stay-below-project-threads",
    kind: "guard",
    source: "Review of #62632: the leading row must not reorder the threads around it.",
    query: "rust",
    threads: [
      ...inProject("rust", ["Port the parser", "Speed up the build"]),
      ...Array.from({ length: 5 }, (_, index) => ({
        title: `Browser trust ${index + 1}`,
        project: "ops",
        daysAgo: 20 + index,
      })),
      { title: "Pick a language", project: "ops", daysAgo: 1, messages: ["Should we use Rust?"] },
    ],
    expect: { thread: "Port the parser", within: 4, above: "Browser trust 1" },
  },
  {
    id: "title-before-mention",
    kind: "guard",
    source: "Overcorrection: a thread whose title holds the word leads one that mentions it.",
    query: "favicon",
    threads: [
      ...dashboardThreads,
      {
        title: "Weekly review",
        project: "favicon-tools",
        daysAgo: 0,
        messages: ["The favicon is still wrong.", "Did the favicon fix ship?"],
      },
      {
        title: "Site polish",
        project: "ops",
        daysAgo: 0,
        messages: ["The favicon is still wrong.", "Did the favicon fix ship?"],
      },
    ],
    expect: { thread: "Fix favicon detection", within: 2, above: "Site polish" },
  },
  {
    id: "part-of-a-word-is-no-mention",
    kind: "guard",
    source: "Overcorrection: a message holding the query inside another word stays last.",
    query: "rust",
    threads: [
      ...inProject("rust", ["Port the parser", "Speed up the build"]),
      {
        title: "Certificate errors",
        project: "ops",
        daysAgo: 0,
        messages: ["Why does the browser not trust this certificate?"],
      },
    ],
    expect: { thread: "Speed up the build", within: VISIBLE_ROWS, above: "Certificate errors" },
  },
];
