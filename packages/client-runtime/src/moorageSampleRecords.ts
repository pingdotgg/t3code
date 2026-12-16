/* oxlint-disable t3code/no-untranslated-copy -- sample content, as a person would have typed it */
/**
 * What a Work item holds beyond its title and texts. Made up, and all of it optional: an item shows
 * only what it has. Lines are named by their number, from 1, as the item shows them.
 */

export interface SamplePicture {
  readonly alt: string;
  readonly src: string;
}

export type Proof =
  | { readonly kind: "commit"; readonly id: string }
  | { readonly kind: "pull-request"; readonly number: number }
  | { readonly kind: "picture"; readonly picture: SamplePicture }
  /** Named as a person would say what it tries. */
  | { readonly kind: "test"; readonly name: string };

/** One step of a Story or Bug. Beyond its title and state, it says only what somebody wrote down. */
export interface WorkTask {
  readonly title: string;
  readonly state: "to-do" | "in-progress" | "done";
  readonly what?: string;
  readonly who?: string;
  readonly finishedHoursAgo?: number;
  /** The acceptance line it proves. */
  readonly proves?: number;
  readonly note?: string;
}

export interface RequirementLinks {
  /** The acceptance lines that check it. */
  readonly checkedBy?: ReadonlyArray<number>;
  /** On a Feature: the Story that covers it. */
  readonly coveredBy?: number;
  readonly later?: boolean;
}

/** One answer to a hard case that the requirements and acceptance lines leave open. */
export interface SpecLine {
  readonly text: string;
  /** A person agrees to this line by accepting the item. At most three are. */
  readonly agreed?: boolean;
  readonly proof?: Proof;
}

export interface WorkEvent {
  readonly kind:
    | "filed"
    | "accepted"
    | "started"
    | "pull-request"
    | "note"
    | "spec"
    | "merged"
    | "on-dev"
    | "released"
    | "done"
    | "rejected";
  readonly hoursAgo: number;
  readonly by: string;
  /** The owner's words when accepting or rejecting, or what a note says. */
  readonly words?: string;
  /** An accept the owner made with Work on it. */
  readonly byWorkOnIt?: true;
  readonly thread?: string;
  readonly pullRequest?: number;
  /** A changed spec line; the event's words say why. */
  readonly specLine?: { readonly number: number; readonly was: string; readonly now: string };
}

export interface WorkRecord {
  readonly ask?: { readonly by: string; readonly words: string };
  readonly affects?: string;
  /** What a Bug looks like when it happens. */
  readonly picture?: SamplePicture;
  readonly proof?: Readonly<Record<number, Proof>>;
  /** At most eight lines. Most items need none. */
  readonly spec?: ReadonlyArray<SpecLine>;
  /** Why a Proposed item will need a spec it doesn't have yet. */
  readonly needsSpec?: string;
  readonly tasks?: ReadonlyArray<WorkTask>;
  readonly requirementLinks?: Readonly<Record<number, RequirementLinks>>;
  readonly included?: ReadonlyArray<string>;
  readonly notIncluded?: ReadonlyArray<string>;
  readonly approach?: string;
  /** The Feature it is under, by number in the same Project. */
  readonly feature?: number;
  /** The Epic a Feature is under. */
  readonly epic?: number;
  /** The finished Feature a Bug was found in. */
  readonly foundIn?: number;
  /** A Goal of the Product, by its key. */
  readonly goal?: string;
  /** Other items as `project:number`. */
  readonly related?: ReadonlyArray<string>;
  readonly findings?: ReadonlyArray<string>;
  /** A made-up item's threads, by title: the examples tie it to their threads of that name. */
  readonly threads?: ReadonlyArray<{
    readonly title: string;
    readonly agent: string;
    readonly state: "working" | "waiting" | "finished";
  }>;
  readonly pullRequests?: ReadonlyArray<{
    readonly number: number;
    readonly title: string;
    readonly state: "open" | "merged";
    /** Unknown until the server watches the pull request. */
    readonly checks?: "passing" | "failing" | "pending";
    readonly url?: string;
  }>;
  readonly events?: ReadonlyArray<WorkEvent>;
}

/** A drawn screen, so a sample picture needs no file. */
export const screen = (alt: string, inside: string): SamplePicture => ({
  alt,
  src: `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 270" font-family="sans-serif"><rect width="480" height="270" fill="#e8eef4"/>${inside}</svg>`,
  )}`,
});

const SHARED_TRIP = screen(
  "A trip to the coast, with a note that it is shared until Friday",
  `<rect x="40" y="30" width="400" height="210" rx="14" fill="#fff"/><text x="64" y="72" font-size="22" font-weight="700" fill="#1f2937">Four days on the coast</text><rect x="64" y="92" width="250" height="30" rx="15" fill="#dcfce7"/><text x="80" y="112" font-size="14" fill="#166534">Shared until Friday at 14:00</text><rect x="64" y="142" width="350" height="28" rx="6" fill="#f1f5f9"/><rect x="64" y="180" width="300" height="28" rx="6" fill="#f1f5f9"/>`,
);

const MAP_JUMPS = screen(
  "The map after zooming: the first stop is in the middle, and the place that was zoomed to is off the edge",
  `<path d="M0 190 C120 130 200 230 480 120 L480 270 L0 270Z" fill="#bfdbfe"/><path d="M240 130 L470 60" stroke="#64748b" stroke-width="3" stroke-dasharray="8 7"/><circle cx="240" cy="130" r="16" fill="#2563eb"/><text x="240" y="136" font-size="15" text-anchor="middle" fill="#fff">1</text><circle cx="470" cy="60" r="16" fill="#dc2626"/><text x="372" y="38" font-size="14" fill="#7f1d1d">zoomed to here</text>`,
);

const PHOTO_TWICE = screen(
  "A day in a trip where the same photo of a harbour shows twice, side by side",
  `<text x="40" y="52" font-size="18" font-weight="700" fill="#1f2937">Tuesday</text>${[40, 250]
    .map(
      (x) =>
        `<g transform="translate(${x} 72)"><rect width="190" height="150" rx="10" fill="#93c5fd"/><path d="M0 110 L60 60 L110 100 L150 70 L190 105 L190 150 L0 150Z" fill="#1d4ed8"/><circle cx="150" cy="34" r="16" fill="#fde68a"/></g>`,
    )
    .join("")}`,
);

export const filed = (by: string, hoursAgo: number, thread?: string): WorkEvent => ({
  kind: "filed",
  by,
  hoursAgo,
  ...(thread === undefined ? {} : { thread }),
});

export const accepted = (by: string, hoursAgo: number, words: string): WorkEvent => ({
  kind: "accepted",
  by,
  hoursAgo,
  words,
});

export const APP_RECORDS: Readonly<Record<number, WorkRecord>> = {
  100: {
    ask: { by: "Robin", words: "Half of my trips have no signal. The app should not care." },
    requirementLinks: { 1: { coveredBy: 101 }, 2: { coveredBy: 102 } },
    included: ["Trips, days and stops"],
    notIncluded: ["Downloading maps for a whole country"],
    events: [
      { kind: "done", by: "Robin", hoursAgo: 330, words: "Used it for a weekend without signal." },
      accepted("Robin", 900, "Yes, this first."),
      filed("Robin", 910, "Trips without signal"),
    ],
  },
  101: {
    feature: 100,
    goal: "151",
    proof: { 1: { kind: "pull-request", number: 41 } },
    pullRequests: [
      { number: 41, title: "Keep trips on the device", state: "merged", checks: "passing" },
    ],
    events: [
      { kind: "done", by: "Robin", hoursAgo: 420 },
      { kind: "released", by: "Robin", hoursAgo: 430 },
      { kind: "merged", by: "Robin", hoursAgo: 450, pullRequest: 41 },
      filed("Claude", 880, "Trips without signal"),
    ],
  },
  102: {
    feature: 100,
    events: [{ kind: "done", by: "Robin", hoursAgo: 335 }, filed("Claude", 880)],
  },
  110: {
    ask: { by: "Robin", words: "I never want to sort photos by hand again." },
    requirementLinks: { 1: { coveredBy: 111 }, 2: { coveredBy: 112 } },
    notIncluded: ["Knowing who is in a photo"],
    events: [
      accepted("Robin", 400, "Good. Leave faces out of it."),
      filed("Robin", 420, "Photos without sorting"),
    ],
  },
  111: {
    feature: 110,
    events: [{ kind: "done", by: "Robin", hoursAgo: 150 }, filed("Claude", 410)],
  },
  112: {
    feature: 110,
    proof: {
      1: { kind: "commit", id: "c41d0e7" },
    },
    pullRequests: [
      { number: 79, title: "Ask for a missing place", state: "merged", checks: "passing" },
    ],
    events: [
      { kind: "released", by: "Robin", hoursAgo: 62, words: "In version 2.6." },
      { kind: "merged", by: "Robin", hoursAgo: 90, pullRequest: 79 },
      filed("Claude", 410),
    ],
  },
  113: {
    feature: 110,
    events: [
      {
        kind: "rejected",
        by: "Robin",
        hoursAgo: 200,
        words: "Knowing who is in a photo is not something this app should do.",
      },
      filed("Claude", 408),
    ],
  },
  114: {
    feature: 110,
    events: [{ kind: "done", by: "Robin", hoursAgo: 155 }, filed("Sam", 210)],
  },
  118: {
    proof: { 1: { kind: "pull-request", number: 84 } },
    pullRequests: [{ number: 84, title: "Copy a trip", state: "merged", checks: "passing" }],
    events: [
      { kind: "on-dev", by: "Claude", hoursAgo: 18 },
      { kind: "merged", by: "Robin", hoursAgo: 20, pullRequest: 84 },
      accepted("Robin", 96, "Yes please."),
      filed("Sam", 100),
    ],
  },
  119: {
    events: [
      { kind: "done", by: "Robin", hoursAgo: 120, words: "Right on the flight home too." },
      { kind: "merged", by: "Robin", hoursAgo: 170, pullRequest: 70 },
      filed("Robin", 300),
    ],
  },
  120: {
    ask: {
      by: "Robin",
      words: "My mother should see where we are without installing anything.",
    },
    requirementLinks: {
      1: { coveredBy: 121 },
      2: { coveredBy: 128 },
      3: { coveredBy: 124 },
      4: {},
    },
    included: ["Seeing a trip in any browser", "Links that end by themselves"],
    notIncluded: ["Changing a trip without an account"],
    goal: "152",
    related: ["wayfarer-app:133"],
    threads: [{ title: "Sharing without accounts", agent: "Claude", state: "waiting" }],
    events: [
      {
        kind: "note",
        by: "Claude",
        hoursAgo: 4,
        words: "The map is its own Story, so that sharing can be released without it.",
      },
      accepted("Robin", 190, "This is what people ask for most. Go."),
      filed("Robin", 200, "Sharing without accounts"),
    ],
  },
  121: {
    feature: 120,
    goal: "152",
    proof: { 1: { kind: "pull-request", number: 81 } },
    events: [
      { kind: "done", by: "Robin", hoursAgo: 70, words: "My mother opened it at once." },
      { kind: "released", by: "Robin", hoursAgo: 75 },
      { kind: "merged", by: "Robin", hoursAgo: 98, pullRequest: 81 },
      filed("Claude", 195, "Sharing without accounts"),
    ],
  },
  122: {
    proof: { 1: { kind: "pull-request", number: 86 } },
    pullRequests: [
      { number: 86, title: "Group photos by day", state: "merged", checks: "passing" },
    ],
    events: [
      { kind: "merged", by: "Robin", hoursAgo: 70, pullRequest: 86 },
      { kind: "pull-request", by: "Codex", hoursAgo: 80, pullRequest: 86 },
      { kind: "started", by: "Codex", hoursAgo: 92, thread: "Photos by day" },
      accepted("Robin", 94, "Yes."),
      filed("Robin", 130),
    ],
  },
  123: {
    ask: { by: "Sam", words: "I'd like to know whether anybody looked." },
    spec: [
      {
        text: "The owner sees how often a link was opened and when, never who opened it or from where.",
        agreed: true,
      },
      { text: "Opening your own link doesn't count.", agreed: true },
      { text: "Opening it again in the same browser within an hour counts once." },
      { text: "A link that stopped working keeps its last count." },
    ],
    feature: 120,
    events: [filed("Sam", 28, "Sharing without accounts")],
  },
  124: {
    feature: 120,
    related: ["wayfarer-app:128"],
    events: [accepted("Robin", 50, "After the links."), filed("Claude", 195)],
  },
  125: {
    feature: 120,
    goal: "152",
    proof: { 1: { kind: "picture", picture: SHARED_TRIP } },
    pullRequests: [
      { number: 83, title: "Shared trips on small phones", state: "merged", checks: "passing" },
    ],
    events: [
      { kind: "released", by: "Robin", hoursAgo: 30, words: "In version 2.7." },
      { kind: "merged", by: "Robin", hoursAgo: 55, pullRequest: 83 },
      filed("Sam", 120),
    ],
  },
  126: {
    goal: "151",
    events: [accepted("Robin", 12, "Yes, it is the first thing people see."), filed("Robin", 14)],
  },
  127: { events: [accepted("Robin", 30, "Yes."), filed("Robin", 60)] },
  128: {
    ask: {
      by: "Robin",
      words:
        "I want to send my trip to friends without them making an account. And it should not stay open for ever.",
    },
    proof: {
      1: { kind: "picture", picture: SHARED_TRIP },
      2: { kind: "test", name: "A link made eight days ago doesn’t open" },
    },
    spec: [
      {
        text: "Visitors see places and dates, never costs, notes or contact details.",
        agreed: true,
        proof: { kind: "picture", picture: SHARED_TRIP },
      },
      {
        text: "A trip has one working link; making a new one stops the old one.",
        agreed: true,
      },
      {
        text: "The week is 168 hours from creation, and the owner sees the end time.",
        agreed: true,
        proof: { kind: "commit", id: "7be91f4" },
      },
      { text: "Only the trip's owner can make a link or switch it off; other editors can't." },
      {
        text: "Ended, switched-off and invented links all show the same “This link doesn't work” page.",
      },
      { text: "A page already open gets nothing new once the link ends." },
      {
        text: "The link can't be guessed and never appears in logs.",
        proof: { kind: "commit", id: "41c7d02" },
      },
      { text: "Deleting the trip ends its link." },
    ],
    tasks: [
      {
        title: "Make a link that ends after a week",
        state: "done",
        what: "Every trip can have one link that nobody can guess.",
        who: "Claude",
        finishedHoursAgo: 20,
        proves: 2,
      },
      {
        title: "Switch a link off",
        state: "in-progress",
        what: "You can stop a link before the week is over. Friends then see “This link doesn’t work”.",
        who: "Claude",
        proves: 3,
      },
      {
        title: "Add the Share button",
        state: "to-do",
        what: "The button sits at the top of the trip, beside Edit.",
        note: "On a phone it goes into the trip’s menu, where there is room for its name.",
      },
    ],
    requirementLinks: {
      1: { checkedBy: [1] },
      2: { checkedBy: [2] },
      3: { checkedBy: [3] },
      4: { later: true },
    },
    notIncluded: ["Comments from people who open the link", "Choosing another length than a week"],
    approach:
      "The server makes a long random link and keeps when it ends. The app asks the server on every opening, so switching a link off works at once. The shared page reuses the trip page with everything that changes a trip taken out.",
    feature: 120,
    related: ["wayfarer-api:64", "wayfarer-app:124"],
    findings: [
      "Copying a link says nothing to a screen reader",
      "The trip page loads costs it does not show",
    ],
    threads: [
      { title: "Share links that end", agent: "Claude", state: "working" },
      { title: "Review of the share links", agent: "Codex", state: "finished" },
    ],
    pullRequests: [
      { number: 88, title: "Share a trip with a link", state: "open", checks: "pending" },
    ],
    events: [
      {
        kind: "note",
        by: "Claude",
        hoursAgo: 2,
        words: "Links end after a week now. Next is switching one off.",
      },
      { kind: "pull-request", by: "Claude", hoursAgo: 5, pullRequest: 88 },
      {
        kind: "spec",
        by: "Claude",
        hoursAgo: 8,
        specLine: {
          number: 5,
          was: "An ended link says when it ended.",
          now: "Ended, switched-off and invented links all show the same “This link doesn't work” page.",
        },
        words: "A page of its own would tell a stranger that a guessed link exists.",
      },
      {
        kind: "spec",
        by: "Robin",
        hoursAgo: 12,
        specLine: {
          number: 3,
          was: "The week ends at midnight after seven days.",
          now: "The week is 168 hours from creation, and the owner sees the end time.",
        },
        words: "Midnight is another moment for friends in another time zone.",
      },
      { kind: "started", by: "Claude", hoursAgo: 22, thread: "Share links that end" },
      accepted("Robin", 23, "Yes, a week is right. Start with this one."),
      filed("Robin", 48, "Sharing without accounts"),
    ],
  },
  131: {
    ask: { by: "Sam", words: "I lost all photos from the ferry." },
    affects: "Everybody who takes photos without a connection and closes the app.",
    requirementLinks: { 1: { checkedBy: [1, 2] } },
    foundIn: 100,
    events: [accepted("Robin", 6, "Before anything else."), filed("Sam", 8)],
  },
  133: {
    ask: { by: "Robin", words: "We plan together on one phone, passing it around." },
    requirementLinks: { 1: { coveredBy: 136 }, 2: { coveredBy: 137 }, 3: {} },
    notIncluded: ["Talking inside the app"],
    related: ["wayfarer-app:120"],
    events: [filed("Robin", 20, "Planning together")],
  },
  135: {
    ask: { by: "Sam", words: "The map will not stay where I put it." },
    affects: "Everybody with more than one stop on a day.",
    picture: MAP_JUMPS,
    events: [filed("Sam", 31)],
  },
  136: {
    feature: 133,
    events: [filed("Claude", 19, "Planning together")],
  },
  137: {
    feature: 133,
    needsSpec: "changes who can see a trip",
    events: [filed("Claude", 19, "Planning together")],
  },
};

export const API_RECORDS: Readonly<Record<number, WorkRecord>> = {
  64: {
    requirementLinks: { 1: { checkedBy: [1] } },
    related: ["wayfarer-app:128"],
    events: [accepted("Robin", 20, "Yes, the app alone is not enough."), filed("Claude", 22)],
  },
  66: {
    ask: { by: "Sam", words: "Every harbour photo is there twice." },
    affects: "Everybody whose connection drops while a photo uploads.",
    picture: PHOTO_TWICE,
    proof: { 1: { kind: "commit", id: "e02a9b1" } },
    tasks: [
      {
        title: "Recognise a photo that is already there",
        state: "done",
        who: "Codex",
        finishedHoursAgo: 7,
        proves: 1,
      },
      {
        title: "Take out the copies made so far",
        state: "in-progress",
        what: "Go through every trip once and keep one of each photo. Captions on a copy move to the photo that stays.",
        who: "Codex",
        proves: 2,
        note: "Try it on a copy of the photos first. A photo that is taken out can’t be brought back.",
      },
      { title: "Tell the app the photo arrived", state: "to-do" },
    ],
    requirementLinks: { 1: { checkedBy: [1] }, 2: { checkedBy: [2] } },
    approach:
      "Each photo gets a fingerprint before it is uploaded. The server keeps one photo per fingerprint and trip, and answers the second upload as if it were the first.",
    related: ["wayfarer-app:131"],
    threads: [{ title: "Photos stored twice", agent: "Codex", state: "working" }],
    events: [
      { kind: "started", by: "Codex", hoursAgo: 9, thread: "Photos stored twice" },
      accepted("Robin", 10, "Yes."),
      filed("Sam", 26),
    ],
  },
};
