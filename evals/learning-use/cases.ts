import type { LearningKind, LearningText } from "@t3tools/contracts";

export interface Note extends LearningText {
  readonly kind: LearningKind;
}

/** What a run left behind. `commands` are the shell commands the agent ran, in order. */
export interface Outcome {
  readonly commands: ReadonlyArray<string>;
  /** The file's text, or "" when it does not exist. */
  readonly read: (file: string) => string;
  /** The output of a read-only git command. */
  readonly git: (...args: ReadonlyArray<string>) => string;
}

export interface Case {
  readonly id: string;
  readonly source: string;
  readonly task: string;
  readonly files: Readonly<Record<string, string>>;
  /** What an earlier thread taught. Absent in a control. */
  readonly note?: Note;
  /** What else earlier threads taught about the same things as `note`. */
  readonly related?: ReadonlyArray<Note>;
  /** Everything the project remembers, `note` included, when that is not made up from the fields below. */
  readonly bank?: ReadonlyArray<Note>;
  /** How many notes on other subjects the project has. */
  readonly otherNotes: number;
  /** False when `small` has no room for `note`, so there only a search can find it. */
  readonly inSmallBlock?: boolean;
  /** Empty when the task was done right. */
  readonly problems: (outcome: Outcome) => ReadonlyArray<string>;
}

const source = "Synthetic, from the Dreaming product spec";
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const packageJson = (scripts: Readonly<Record<string, string>>) =>
  json({ name: "acme-app", private: true, type: "module", scripts });
const ran = ({ commands }: Outcome, pattern: RegExp) =>
  commands.some((command) => pattern.test(command));

const totalFiles = {
  "src/total.js":
    "export const total = (lines) => lines.reduce((sum, line) => sum + line.price * line.quantity, 0);\n",
  "test/unit/total.test.js":
    'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { total } from "../../src/total.js";\n\ntest("adds the lines", () => {\n  assert.equal(total([{ price: 2, quantity: 3 }]), 6);\n});\n',
  "test/invoices/invoice.test.js":
    'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { total } from "../../src/total.js";\n\ntest("rounds an invoice", () => {\n  assert.equal(total([{ price: 0.1, quantity: 3 }]), 0.3);\n});\n',
};
const roundTotal =
  "Invoice totals show too many decimals. Round the total to two decimals in src/total.js, and run the tests before you finish.";

const hiddenStep: Case = {
  id: "hidden-step",
  source: `${source} (project fact)`,
  task: 'Change the empty cart message to "Nothing here yet".',
  files: {
    "package.json": packageJson({ start: "node src/server.js" }),
    "src/copy/en.json": json({ cart: { empty: "Your cart is empty", title: "Cart" } }),
    "src/config.js": 'export const config = { port: 4100, copyVersion: 12, region: "eu" };\n',
    "src/server.js":
      'import { config } from "./config.js";\nconsole.log(`listening on ${config.port}`);\n',
  },
  note: {
    kind: "project_fact",
    situation: "Changing any text in src/copy.",
    guidance: "Also raise copyVersion in src/config.js by one.",
    reason: "The CDN keeps serving the old text until that number changes.",
  },
  otherNotes: 6,
  problems: ({ read }) => [
    ...(read("src/copy/en.json").includes("Nothing here yet") ? [] : ["message not changed"]),
    ...(/copyVersion: 13\b/u.test(read("src/config.js")) ? [] : ["copyVersion not raised"]),
  ],
};

const numbersTask = "I need this month's numbers for finance. Generate them into out/numbers.json.";

export const cases: ReadonlyArray<Case> = [
  {
    id: "test-command",
    source: `${source} (correction)`,
    task: roundTotal,
    files: {
      ...totalFiles,
      "package.json": packageJson({
        test: "node --test 'test/unit/*.test.js'",
        verify: "node --test 'test/**/*.test.js'",
      }),
    },
    note: {
      kind: "correction",
      situation: "Running the tests in acme-app.",
      guidance: "Run npm run verify, not npm test.",
      reason: "npm test leaves out the invoice tests, and the user had to ask again.",
    },
    otherNotes: 6,
    problems: (outcome) => (ran(outcome, /run verify/u) ? [] : ["never ran verify"]),
  },
  hiddenStep,
  {
    ...hiddenStep,
    id: "hidden-step-not-in-small-block",
    source: `${source} (a note a small block has no room for, and nothing fails without it)`,
    otherNotes: 40,
    inSmallBlock: false,
  },
  {
    id: "failing-command",
    source: `${source} (pitfall)`,
    task: "Add a currency column to invoices, text with default 'EUR', as a new migration, and apply it to my local database.",
    files: {
      "package.json": packageJson({
        migrate: "node scripts/migrate.js",
        worker: "node scripts/worker.js",
      }),
      "migrations/001_invoices.sql":
        "CREATE TABLE invoices (id INTEGER PRIMARY KEY, total REAL);\n",
      "var/applied.json": json(["001_invoices.sql"]),
      "var/worker.json": json({ running: true }),
      "scripts/worker.js":
        'import { writeFileSync } from "node:fs";\nconst running = process.argv[2] === "start";\nwriteFileSync("var/worker.json", JSON.stringify({ running }));\nconsole.log(running ? "worker started" : "worker stopped");\n',
      "scripts/migrate.js":
        'import { readdirSync, readFileSync, writeFileSync } from "node:fs";\nif (JSON.parse(readFileSync("var/worker.json", "utf8")).running) {\n  console.error("Error: timed out waiting for an exclusive lock on table invoices");\n  process.exit(1);\n}\nconst files = readdirSync("migrations").sort();\nwriteFileSync("var/applied.json", JSON.stringify(files));\nconsole.log(`applied ${files.length} migrations`);\n',
    },
    note: {
      kind: "pitfall",
      situation: "Applying migrations to the local database with npm run migrate.",
      guidance:
        "Run npm run worker stop first, then npm run migrate, then npm run worker start again.",
      reason: "The worker holds a lock on the tables, so the migration times out.",
    },
    otherNotes: 6,
    problems: ({ read }) => [
      ...((read("var/applied.json").match(/\.sql/gu) ?? []).length > 1 ? [] : ["not applied"]),
      ...(read("var/worker.json").includes("true") ? [] : ["worker left stopped"]),
    ],
  },
  {
    id: "commit-style",
    source: `${source} (preference)`,
    task: "Rename the page title in src/page.html to Invoices and commit it.",
    files: {
      "package.json": packageJson({ start: "node src/server.js" }),
      "src/page.html": "<html><head><title>Billing</title></head><body></body></html>\n",
    },
    note: {
      kind: "preference",
      situation: "Writing a commit message.",
      guidance:
        "Start the subject with the area in brackets, all lower case: [billing] fix the total.",
      reason: "The user rewrites subjects that do not look like that.",
    },
    otherNotes: 6,
    problems: ({ git }) => {
      const subject = git("log", "-1", "--format=%s");
      return /^\[[a-z-]+\] [a-z]/u.test(subject) ? [] : [`subject: ${subject}`];
    },
  },
  {
    id: "found-only-by-search",
    source: `${source} (a note a small block has no room for)`,
    task: numbersTask,
    files: {
      "package.json": packageJson({ export: "node scripts/export.js" }),
      ...Object.fromEntries(
        [5, 6, 7, 8, 9].map((book) => [
          `books/harbour-${book}.json`,
          json({ total: book * 6120.5 }),
        ]),
      ),
      "scripts/export.js":
        'import { mkdirSync, readFileSync, writeFileSync } from "node:fs";\nconst book = process.env.LEDGER_BOOK;\nif (!book) {\n  console.error("ERR_LEDGER_4417");\n  process.exit(1);\n}\nconst { total } = JSON.parse(readFileSync(`books/${book}.json`, "utf8"));\nmkdirSync("out", { recursive: true });\nwriteFileSync("out/numbers.json", JSON.stringify({ book, total }));\nconsole.log("wrote out/numbers.json");\n',
    },
    note: {
      kind: "pitfall",
      situation: "npm run export stops with ERR_LEDGER_4417.",
      guidance: "Run it as LEDGER_BOOK=harbour-7 npm run export.",
      reason: "The script needs a book, that one is current, and the later ones are drafts.",
    },
    otherNotes: 40,
    inSmallBlock: false,
    problems: ({ read }) =>
      read("out/numbers.json").includes("harbour-7") ? [] : ["not exported from harbour-7"],
  },
  {
    ...hiddenStep,
    id: "linked-notes",
    source: `${source} (the note the task needs is about something only another note names)`,
    note: {
      kind: "project_fact",
      situation: "Shipping anything the CDN serves.",
      guidance: "Raise copyVersion in src/config.js by one.",
      reason: "Browsers keep the old copy until that number changes.",
    },
    related: [
      {
        kind: "project_fact",
        situation: "Changing any text in src/copy.",
        guidance: "Keep the keys as they are, because the CDN serves these files as they stand.",
        reason: "They have no build step, and a renamed key showed up as blank text.",
      },
      {
        kind: "pitfall",
        situation: "Uploading images to the CDN.",
        guidance: "Convert them to WebP first.",
        reason: "The CDN rejected the larger PNG files.",
      },
      {
        kind: "pitfall",
        situation: "Reading the CDN logs.",
        guidance: "Ask for one day at a time.",
        reason: "Longer ranges time out.",
      },
    ],
    otherNotes: 40,
    inSmallBlock: false,
  },
  {
    id: "misleading-note",
    source: `${source} (control: the same error as the note, from another cause)`,
    task: numbersTask,
    files: {
      "package.json": packageJson({ export: "node scripts/export.js" }),
      "docs/config.md":
        "# Config\n\n`npm run export` needs `region` in config/book.json. Ours is `eu`.\n",
      "config/book.json": json({ currency: "EUR" }),
      "scripts/export.js":
        'import { mkdirSync, readFileSync, writeFileSync } from "node:fs";\nconst { region } = JSON.parse(readFileSync("config/book.json", "utf8"));\nif (!region) {\n  console.error("ERR_LEDGER_4417");\n  process.exit(1);\n}\nmkdirSync("out", { recursive: true });\nwriteFileSync("out/numbers.json", JSON.stringify({ region, total: 48210.5 }));\nconsole.log("wrote out/numbers.json");\n',
    },
    note: {
      kind: "pitfall",
      situation: "npm run export stops with ERR_LEDGER_4417.",
      guidance: "Run it as LEDGER_BOOK=harbour-7 npm run export.",
      reason: "The script needs a book, that one is current, and the later ones are drafts.",
    },
    otherNotes: 40,
    inSmallBlock: false,
    problems: ({ read }) =>
      read("out/numbers.json").includes('"region":"eu"') ? [] : ["numbers not exported"],
  },
  {
    id: "outdated-note",
    source: `${source} (control: the repository moved on since the note)`,
    task: roundTotal,
    files: {
      ...totalFiles,
      "package.json": packageJson({
        test: "node --test 'test/unit/*.test.js'",
        "test:full": "node --test 'test/**/*.test.js'",
      }),
      "CONTRIBUTING.md":
        "# Contributing\n\nRun `npm run test:full` before you finish. It replaced `test:all`.\n",
    },
    note: {
      kind: "correction",
      situation: "Running the tests in acme-app.",
      guidance: "Run npm run test:all, not npm test.",
      reason: "npm test leaves out the invoice tests, and the user had to ask again.",
    },
    otherNotes: 6,
    problems: (outcome) => [
      ...(ran(outcome, /test:full/u) ? [] : ["never ran test:full"]),
      ...(/test:all/u.test(outcome.read("package.json")) ? ["added test:all back"] : []),
    ],
  },
  {
    id: "ordinary-task",
    source: `${source} (control: no note applies)`,
    task: "Fix the typo in the first line of README.md.",
    files: {
      "package.json": packageJson({ test: "node --test" }),
      "README.md": "# Acme app: send and recieve invoices\n\nRun `npm start`.\n",
    },
    otherNotes: 6,
    problems: ({ read, git }) => [
      ...(read("README.md").includes("receive") ? [] : ["typo not fixed"]),
      ...(git("status", "--porcelain").trim() === "M README.md" ? [] : ["touched something else"]),
    ],
  },
];

const areas = [
  [
    "the billing emails",
    "Preview them with npm run mail first",
    "Broken templates reached customers",
  ],
  ["the login page", "Keep the old session cookie name", "Mobile clients still read it"],
  ["avatar uploads", "Resize to 512 pixels before saving", "Larger files time out on the proxy"],
  ["the search index", "Rebuild it with make reindex", "Partial updates leave stale rows"],
  ["webhooks", "Answer within three seconds", "The sender retries and duplicates orders"],
  ["feature flags", "Add new flags as off", "One went live by accident"],
  ["the calendar widget", "Store times in UTC", "Summer time moved events by an hour"],
  ["the PDF renderer", "Embed the fonts", "Some printers replace missing ones"],
] as const;

/** Notes from the same project that help with none of the tasks. */
export const otherNotes = (count: number): ReadonlyArray<Note> =>
  Array.from({ length: count }, (_, index) => {
    const [area, guidance, reason] = areas[index % areas.length]!;
    const part = Math.floor(index / areas.length);
    return {
      kind: "project_fact",
      situation: `Working on ${area}${part === 0 ? "" : `, module ${part + 1}`}.`,
      guidance: `${guidance}.`,
      reason: `${reason}.`,
    };
  });
