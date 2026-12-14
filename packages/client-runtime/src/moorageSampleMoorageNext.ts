/* oxlint-disable t3code/no-untranslated-copy -- sample content, as a person would have typed it */
/**
 * Moorage Next's own Work as it would look here. Invented: the people, numbers, dates and
 * measurements are not those of the real repository.
 */
import { weekly, type Goal } from "./moorageSampleGoals.ts";
import {
  accepted,
  filed,
  screen,
  type WorkEvent,
  type WorkRecord,
} from "./moorageSampleRecords.ts";
import type { Milestone, WorkRow } from "./moorageSampleWork.ts";

/** Its state's name and when it changed last are worked out from the rest. */
export type SampleItem = Omit<WorkRow, "stateLabel" | "hoursAgo" | "record"> & {
  readonly record: WorkRecord & { readonly events: ReadonlyArray<WorkEvent> };
};

const started = (by: string, hoursAgo: number, thread: string): WorkEvent => ({
  kind: "started",
  by,
  hoursAgo,
  thread,
});
const opened = (by: string, hoursAgo: number, pullRequest: number): WorkEvent => ({
  kind: "pull-request",
  by,
  hoursAgo,
  pullRequest,
});
const merged = (hoursAgo: number, pullRequest: number): WorkEvent => ({
  kind: "merged",
  by: "Robin",
  hoursAgo,
  pullRequest,
});
const onDev = (hoursAgo: number): WorkEvent => ({ kind: "on-dev", by: "Claude", hoursAgo });
const note = (by: string, hoursAgo: number, words: string): WorkEvent => ({
  kind: "note",
  by,
  hoursAgo,
  words,
});
const decided =
  (kind: "released" | "done" | "rejected") =>
  (hoursAgo: number, words: string): WorkEvent => ({ kind, by: "Robin", hoursAgo, words });
const released = decided("released");
const done = decided("done");
const rejected = decided("rejected");

const WRONG_DATA = screen(
  "The Moorage Next window, with a thread list that belongs to T3 Code",
  `<rect x="40" y="26" width="400" height="218" rx="12" fill="#fff"/><path d="M40 38a12 12 0 0 1 12-12h118v218H52a12 12 0 0 1-12-12Z" fill="#f1f5f9"/><text x="56" y="54" font-size="14" font-weight="700" fill="#1f2937">Moorage Next</text>${[78, 106, 134].map((y) => `<rect x="56" y="${y}" width="96" height="16" rx="4" fill="#fecaca"/>`).join("")}<path d="M160 114 L214 114" stroke="#b91c1c" stroke-width="2"/><text x="220" y="110" font-size="14" fill="#7f1d1d">These threads are</text><text x="220" y="128" font-size="14" fill="#7f1d1d">T3 Code's, not ours</text>`,
);

const NEXT_SENTENCE = screen(
  "The top of an item: its title, its state, and the sentence that it is ready to build, with a Start button",
  `<rect x="40" y="46" width="400" height="178" rx="12" fill="#fff"/><text x="62" y="84" font-size="18" font-weight="700" fill="#1f2937">A setup that fails says why</text><rect x="62" y="100" width="54" height="20" rx="5" fill="#dbeafe"/><text x="71" y="115" font-size="13" fill="#1d4ed8">Ready</text><rect x="62" y="140" width="356" height="52" rx="8" fill="#f8fafc" stroke="#e2e8f0"/><text x="78" y="171" font-size="15" fill="#1f2937">Ready to build</text><rect x="340" y="152" width="62" height="28" rx="6" fill="#1d4ed8"/><text x="355" y="171" font-size="14" fill="#fff">Start</text>`,
);

const KEPT_FOLDER = screen(
  "A Project's folders: one is in use, and one is kept because two files in it are not saved anywhere else",
  `<rect x="40" y="40" width="400" height="190" rx="12" fill="#fff"/><text x="62" y="76" font-size="18" font-weight="700" fill="#1f2937">Folders</text><rect x="62" y="92" width="356" height="48" rx="8" fill="#f8fafc"/><text x="78" y="121" font-size="14" fill="#1f2937">Folders that clean themselves up</text><text x="366" y="121" font-size="13" fill="#64748b">In use</text><rect x="62" y="148" width="356" height="62" rx="8" fill="#fffbeb"/><text x="78" y="174" font-size="14" fill="#1f2937">Add a repository</text><text x="78" y="195" font-size="13" fill="#92400e">Kept: 2 changed files are nowhere else</text>`,
);

export const MOORAGE_NEXT_ITEMS: ReadonlyArray<SampleItem> = [
  {
    number: 2,
    kind: "feature",
    state: "done",
    title: "Moorage Next runs beside T3 Code",
    area: "apps",
    priority: "p0",
    size: "l",
    detail: {
      purpose: "Moorage Next can be tried without giving up the app that is in use today.",
      problem: "It is built from T3 Code, so at first the two took each other's place.",
      requirements: [
        "The two can be told apart at a glance.",
        "Both can run at the same time.",
        "Neither changes anything that belongs to the other.",
      ],
      acceptance: [],
    },
    record: {
      ask: { by: "Robin", words: "I still need T3 Code every day. Put this one next to it." },
      requirementLinks: { 1: { coveredBy: 3 }, 2: { coveredBy: 4 }, 3: { coveredBy: 5 } },
      included: ["The app in the browser", "The desktop app", "The installer"],
      notIncluded: ["Moving threads from T3 Code over"],
      events: [
        done(1150, "Both have been open all week."),
        accepted("Robin", 1930, "Yes, before everything else."),
        filed("Robin", 1950, "A workbench of our own"),
      ],
    },
  },
  {
    number: 3,
    kind: "story",
    state: "done",
    title: "Moorage Next has a name and an icon of its own",
    area: "apps",
    priority: "p1",
    size: "m",
    detail: {
      purpose: "Nobody opens the wrong app.",
      problem: "Both apps had the same name and the same icon.",
      requirements: [
        "The name and the icon are the same in the browser, on the desktop and on phones.",
      ],
      acceptance: [
        "Given both apps are installed, When a person looks for one, Then its name and icon say which it is.",
      ],
    },
    record: {
      feature: 2,
      proof: { 1: { kind: "pull-request", number: 4 } },
      requirementLinks: { 1: { checkedBy: [1] } },
      pullRequests: [{ number: 4, title: "Own name and icon", state: "merged", checks: "passing" }],
      events: [
        done(1600, "The anchor is easy to spot."),
        merged(1640, 4),
        started("Claude", 1700, "Own name and icon"),
        accepted("Robin", 1900, "Yes."),
        filed("Claude", 1920, "A workbench of our own"),
      ],
    },
  },
  {
    number: 4,
    kind: "story",
    state: "done",
    title: "Both apps can be open at the same time",
    area: "apps",
    priority: "p1",
    size: "m",
    detail: {
      purpose: "Work in one app goes on while the other one is tried out.",
      problem: "Opening the second app closed the first.",
      requirements: ["Starting, updating or closing one app leaves the other one running."],
      acceptance: [
        "Given T3 Code is open with a running thread, When Moorage Next starts, Then the thread goes on.",
        "Given both are open, When one is closed, Then the other one still answers.",
      ],
    },
    record: {
      feature: 2,
      proof: { 1: { kind: "pull-request", number: 6 }, 2: { kind: "commit", id: "9d20c5a" } },
      requirementLinks: { 1: { checkedBy: [1, 2] } },
      pullRequests: [
        { number: 6, title: "Run next to T3 Code", state: "merged", checks: "passing" },
      ],
      events: [
        done(1400, "Closed and opened both in every order."),
        merged(1450, 6),
        started("Codex", 1500, "Two apps at once"),
        accepted("Robin", 1900, "Yes."),
        filed("Claude", 1920, "A workbench of our own"),
      ],
    },
  },
  {
    number: 5,
    kind: "story",
    state: "done",
    title: "Installing Moorage Next changes nothing in T3 Code",
    area: "apps",
    priority: "p0",
    size: "s",
    detail: {
      purpose: "Trying it costs nothing and can be undone.",
      problem: "The first installer wrote into T3 Code's folder.",
      requirements: ["Moorage Next keeps its threads and settings in a folder of its own."],
      acceptance: [
        "Given T3 Code with threads, When Moorage Next is installed and removed again, Then every thread is still there.",
      ],
    },
    record: {
      feature: 2,
      proof: { 1: { kind: "pull-request", number: 7 } },
      requirementLinks: { 1: { checkedBy: [1] } },
      pullRequests: [
        { number: 7, title: "Install into an own folder", state: "merged", checks: "passing" },
      ],
      events: [
        done(1155, "Installed, removed, nothing was missing."),
        merged(1200, 7),
        started("Claude", 1260, "An installer that stays out of the way"),
        accepted("Robin", 1900, "This one matters most."),
        filed("Claude", 1920, "A workbench of our own"),
      ],
    },
  },
  {
    number: 10,
    kind: "feature",
    state: "accepted",
    title: "A Project is set up from its repository",
    area: "projects",
    priority: "p1",
    size: "l",
    detail: {
      purpose: "Naming a repository is all it takes before an agent can work on it.",
      problem:
        "Today a person copies the code, looks up the commands and types them in, once on every computer.",
      requirements: [
        "A Project starts from the address of its repository.",
        "Its branch and its checks are found, and can be changed.",
        "Every thread gets a folder with the code, on the computer it runs on.",
        "Folders that are no longer needed go away.",
        "A setup that fails can be understood without reading its log.",
      ],
      acceptance: [],
    },
    record: {
      ask: {
        by: "Robin",
        words: "I paste the link and it works. I do not want to think about folders ever again.",
      },
      requirementLinks: {
        1: { coveredBy: 11 },
        2: { coveredBy: 12 },
        3: { coveredBy: 13 },
        4: { coveredBy: 14 },
        5: { coveredBy: 15 },
      },
      included: ["Repositories on GitHub, open and private", "Computers that run Moorage Next"],
      notIncluded: ["Making a new repository", "Code that is in no repository"],
      threads: [{ title: "Projects from a link", agent: "Claude", state: "waiting" }],
      events: [
        note(
          "Claude",
          3,
          "Cleaning up is the largest part, so it is being built before the messages for a failed setup.",
        ),
        accepted("Robin", 640, "Yes. This is the one I miss every day."),
        filed("Robin", 660, "Projects from a link"),
      ],
    },
  },
  {
    number: 11,
    kind: "story",
    state: "done",
    title: "Adding a repository is enough to start a Project",
    area: "projects",
    priority: "p1",
    size: "m",
    detail: {
      purpose: "A Project exists a few seconds after its link is pasted.",
      problem: "A Project needed five fields before it could be saved.",
      requirements: [
        "Only the address is asked for.",
        "The Project is named after its repository.",
      ],
      acceptance: [
        "Given the address of a repository, When a person adds it, Then the Project is in the list with its name.",
        "Given a repository that is already a Project, When a person adds it again, Then the app says so and opens it.",
      ],
    },
    record: {
      feature: 10,
      proof: { 1: { kind: "pull-request", number: 12 }, 2: { kind: "commit", id: "52fe0b8" } },
      requirementLinks: { 1: { checkedBy: [1] }, 2: { checkedBy: [1] } },
      pullRequests: [
        { number: 12, title: "Add a Project by its link", state: "merged", checks: "passing" },
      ],
      events: [
        done(430, "Added three in a minute."),
        merged(460, 12),
        started("Claude", 520, "Add a Project by its link"),
        accepted("Robin", 636, "Yes."),
        filed("Claude", 650, "Projects from a link"),
      ],
    },
  },
  {
    number: 12,
    kind: "story",
    state: "done",
    title: "A Project finds its own branch and checks",
    area: "projects",
    priority: "p2",
    size: "m",
    detail: {
      purpose: "The commands are right without anybody looking them up.",
      problem: "A wrong command only showed when the first thread failed.",
      requirements: [
        "The main branch, the setup and the checks are read from the repository.",
        "What was found can be changed, and a change is kept.",
      ],
      acceptance: [
        "Given a repository that says how it is checked, When it becomes a Project, Then its checks are filled in.",
        "Given a command a person changed, When the repository is read again, Then the person's command stays.",
      ],
    },
    record: {
      feature: 10,
      proof: {
        1: { kind: "pull-request", number: 14 },
        2: { kind: "pull-request", number: 14 },
      },
      requirementLinks: { 1: { checkedBy: [1] }, 2: { checkedBy: [2] } },
      pullRequests: [
        { number: 14, title: "Find the branch and the checks", state: "merged", checks: "passing" },
      ],
      events: [
        done(300, "Right for all my repositories but one, and that one has no checks."),
        merged(330, 14),
        started("Codex", 390, "Find the branch and the checks"),
        accepted("Robin", 636, "Yes."),
        filed("Claude", 650, "Projects from a link"),
      ],
    },
  },
  {
    number: 13,
    kind: "story",
    state: "released",
    title: "A computer without the code gets it when the first thread starts",
    area: "projects",
    priority: "p1",
    size: "m",
    detail: {
      purpose: "Any computer that runs Moorage Next can work on any Project.",
      problem: "A Project could only be used on the computer where somebody had copied its code.",
      requirements: ["The first thread on a computer copies the code before it starts."],
      acceptance: [
        "Given a computer without the code, When a thread starts there, Then the code is copied and the thread begins.",
        "Given a copy that takes long, When a person looks at the thread, Then it says how far the copy is.",
      ],
    },
    record: {
      feature: 10,
      proof: { 1: { kind: "pull-request", number: 18 }, 2: { kind: "commit", id: "e71b3d4" } },
      requirementLinks: { 1: { checkedBy: [1, 2] } },
      pullRequests: [
        { number: 18, title: "Copy the code when needed", state: "merged", checks: "passing" },
      ],
      related: ["moorage-next:14"],
      events: [
        released(44, "In version 0.4."),
        merged(70, 18),
        started("Claude", 120, "Code on every computer"),
        accepted("Robin", 400, "Yes, the laptop needs this."),
        filed("Claude", 650, "Projects from a link"),
      ],
    },
  },
  {
    number: 14,
    kind: "story",
    state: "in_progress",
    title: "A Project's folders are made and cleaned up by themselves",
    area: "projects",
    priority: "p1",
    size: "l",
    detail: {
      purpose: "Every thread has a folder to work in, and old folders don't fill the disk.",
      problem:
        "Each thread leaves a full copy of the code behind. Nobody dares to delete them, because one of them might hold work that is nowhere else.",
      requirements: [
        "A thread gets a folder of its own when it starts.",
        "A folder goes away when its work has landed.",
        "Work that is nowhere else is never deleted.",
        "The Project says how much room its folders take.",
      ],
      acceptance: [
        "Given a Project, When two threads start, Then each works in a folder of its own.",
        "Given a thread whose work landed a week ago, When the clean-up runs, Then its folder is gone.",
        "Given a folder with a changed file, When the clean-up runs, Then the folder stays and the Project says why.",
      ],
    },
    record: {
      ask: {
        by: "Robin",
        words:
          "My disk was full again. Clean up after yourself, but if you ever delete something I had not saved, I am done with this app.",
      },
      feature: 10,
      proof: {
        1: { kind: "commit", id: "a83f1c6" },
        3: { kind: "picture", picture: KEPT_FOLDER },
      },
      spec: [
        {
          text: "A folder with unsaved work is never deleted. It stays until a person decides, and the Project says what is in it.",
          agreed: true,
          proof: { kind: "picture", picture: KEPT_FOLDER },
        },
        {
          text: "A folder is kept for a week after its work landed, in case somebody wants to look again.",
          agreed: true,
        },
        {
          text: "Only folders that Moorage Next made are ever deleted. A copy you made yourself is not touched.",
          agreed: true,
          proof: { kind: "commit", id: "0c94be2" },
        },
        {
          text: "Unsaved means changed files, new files, and commits that are on no other computer.",
          proof: { kind: "commit", id: "d15a7f0" },
        },
        {
          text: "Downloaded packages and build results don't count as unsaved. Any other file that Git ignores does.",
        },
        { text: "A folder that an agent or a terminal still uses stays, whatever its age." },
        { text: "When it can't be told whether work is saved, the folder stays." },
        {
          text: "When the disk is full, a new thread says how much room it needs. Nothing is deleted early to make room.",
        },
      ],
      tasks: [
        { title: "Make a folder for each thread", state: "done" },
        {
          title: "Find work that is nowhere else",
          state: "done",
          what: "Ask Git for changed files, new files, and commits that are on no other computer.",
          who: "Claude",
          finishedHoursAgo: 9,
        },
        {
          title: "Show the folders that were kept, and why",
          state: "done",
          who: "Claude",
          finishedHoursAgo: 1,
          proves: 3,
        },
        {
          title: "Delete a folder a week after its work landed",
          state: "in-progress",
          what: "Look once an hour for folders whose work landed more than a week ago, and delete those with nothing unsaved in them.",
          who: "Claude",
          proves: 2,
          note: "When Git doesn’t answer, the folder stays.",
        },
      ],
      requirementLinks: {
        1: { checkedBy: [1] },
        2: { checkedBy: [2] },
        3: { checkedBy: [3] },
        4: { later: true },
      },
      notIncluded: ["Cleaning up folders from before this", "Choosing another length than a week"],
      approach:
        "Moorage Next keeps a list of the folders it made. Once an hour it looks at those whose work landed more than a week ago, and asks Git what in them exists nowhere else. A folder goes only when the answer is nothing. Any doubt, such as an answer that doesn't come, keeps the folder.",
      related: ["moorage-next:13", "moorage-next:17"],
      goal: "folders-stay-small",
      findings: ["A folder keeps its old name when its thread is renamed"],
      threads: [
        { title: "Folders that clean themselves up", agent: "Claude", state: "working" },
        { title: "Second look at deleting folders", agent: "Codex", state: "finished" },
      ],
      pullRequests: [
        { number: 27, title: "Clean up a Project's folders", state: "open", checks: "pending" },
      ],
      events: [
        note("Claude", 1, "Folders with unsaved work are kept and shown. Next is the week."),
        opened("Claude", 4, 27),
        {
          kind: "spec",
          by: "Codex",
          hoursAgo: 7,
          specLine: {
            number: 5,
            was: "Files that Git ignores don't count as unsaved.",
            now: "Downloaded packages and build results don't count as unsaved. Any other file that Git ignores does.",
          },
          words: "Git often ignores files with passwords, and those are nowhere else.",
        },
        started("Claude", 20, "Folders that clean themselves up"),
        accepted("Robin", 21, "Yes, with these three. The first one is the one I care about."),
        filed("Claude", 650, "Projects from a link"),
      ],
    },
  },
  {
    number: 15,
    kind: "story",
    state: "accepted",
    title: "A setup that fails says which step failed and why",
    area: "projects",
    priority: "p2",
    size: "s",
    detail: {
      purpose: "A failed setup is fixed in a minute, without reading a log.",
      problem: "A failed setup shows two hundred lines, and the reason is somewhere in the middle.",
      requirements: [
        "The thread names the step that failed and shows its last lines.",
        "The setup can be tried again from there.",
      ],
      acceptance: [
        "Given a setup whose second step fails, When a person opens the thread, Then it names that step and the reason.",
        "Given a failed setup, When a person chooses Try again, Then it starts at the step that failed.",
      ],
    },
    record: {
      feature: 10,
      requirementLinks: { 1: { checkedBy: [1] }, 2: { checkedBy: [2] } },
      notIncluded: ["Repairing the setup by itself"],
      events: [
        accepted("Robin", 22, "Yes, after the folders."),
        filed("Sam", 200, "Projects from a link"),
      ],
    },
  },
  {
    number: 16,
    kind: "bug",
    state: "landed",
    title: "A repository whose main branch has another name can't be added",
    area: "projects",
    priority: "p2",
    size: "s",
    detail: {
      purpose: "Any repository can be added, whatever its main branch is called.",
      problem: "Adding a repository that has no branch called “main” ends with “Not found”.",
      requirements: [],
      acceptance: [
        "Given a repository whose main branch is called “trunk”, When it is added, Then the Project uses “trunk”.",
      ],
    },
    record: {
      ask: { by: "Sam", words: "It says my repository does not exist. It does." },
      affects: "Everybody with an older repository, or one that chose another name.",
      feature: 10,
      proof: { 1: { kind: "pull-request", number: 25 } },
      approach: "The repository is asked for the name of its main branch instead of guessing it.",
      related: ["moorage-next:12"],
      pullRequests: [
        { number: 25, title: "Ask for the main branch", state: "merged", checks: "passing" },
      ],
      events: [
        merged(9, 25),
        opened("Codex", 14, 25),
        started("Codex", 18, "Branches with other names"),
        accepted("Robin", 19, "Yes."),
        filed("Sam", 30),
      ],
    },
  },
  {
    number: 17,
    kind: "bug",
    state: "accepted",
    title: "A folder name with a space stops the setup",
    area: "projects",
    priority: "p2",
    size: "s",
    detail: {
      purpose: "The setup works wherever the folder is.",
      problem: "When the folder's path has a space in it, the setup stops at its first step.",
      requirements: [],
      acceptance: [
        "Given a folder called “My work”, When a thread starts in it, Then the setup runs to its end.",
      ],
    },
    record: {
      ask: { by: "Sam", words: "It stops right away on my Mac." },
      affects: "Mostly people on a Mac, where such names are common.",
      feature: 10,
      related: ["moorage-next:14"],
      events: [accepted("Robin", 26, "Yes, small and annoying."), filed("Sam", 52)],
    },
  },
  {
    number: 20,
    kind: "feature",
    state: "accepted",
    title: "A Work Item is read and decided in one place",
    area: "work",
    priority: "p1",
    size: "l",
    detail: {
      purpose:
        "A person reads one page and knows what an item is, how far it is and what it needs.",
      problem: "The text, the thread, the pull request and the proof are in four places.",
      requirements: [
        "The item says what happens next, with the button that does it.",
        "Questions that could go wrong later are answered before the work starts.",
        "Every promise shows its proof.",
        "An item opens where a person is, without losing the list.",
        "What happened can be read back.",
        "Two items about the same thing become one.",
      ],
      acceptance: [],
    },
    record: {
      ask: {
        by: "Robin",
        words: "I open an item and I want to decide, not to search. One look should be enough.",
      },
      requirementLinks: {
        1: { coveredBy: 22 },
        2: { coveredBy: 23 },
        3: { coveredBy: 24 },
        4: { coveredBy: 25 },
        5: { coveredBy: 26 },
        6: { coveredBy: 27 },
      },
      included: ["Features, Stories and Bugs", "The browser, the desktop and the phone"],
      notIncluded: ["Writing items by hand, field by field"],
      threads: [{ title: "One page for an item", agent: "Claude", state: "finished" }],
      events: [
        note("Claude", 3, "Three of the Stories can be tried in the test version."),
        accepted("Robin", 520, "Yes. This is the heart of it."),
        filed("Robin", 540, "One page for an item"),
      ],
    },
  },
  {
    number: 21,
    kind: "bug",
    state: "released",
    title: "The desktop app opened T3 Code's data",
    area: "apps",
    priority: "p0",
    size: "s",
    detail: {
      purpose: "Moorage Next only ever opens its own threads.",
      problem:
        "Started from the menu of the computer, the desktop app showed the threads of T3 Code. Both apps then wrote to the same place.",
      requirements: [
        "Without its own folder, the app makes one instead of using another app's.",
        "The app refuses to open data that T3 Code has open.",
      ],
      acceptance: [
        "Given T3 Code with threads, When Moorage Next starts from the menu, Then none of those threads show.",
        "Given a setting that names T3 Code's folder, When Moorage Next starts, Then it says so and stops.",
      ],
    },
    record: {
      ask: { by: "Robin", words: "Why does it show my other threads? That must never happen." },
      affects:
        "Everybody who has both apps and starts this one from the menu. Nothing was lost, but it could have been.",
      picture: WRONG_DATA,
      foundIn: 2,
      proof: { 1: { kind: "pull-request", number: 23 }, 2: { kind: "commit", id: "6b0d9ea" } },
      tasks: [
        { title: "Give the desktop app a folder of its own", state: "done" },
        { title: "Refuse a folder that belongs to T3 Code", state: "done" },
        { title: "Check it on a computer that has both apps", state: "done" },
      ],
      requirementLinks: { 1: { checkedBy: [1] }, 2: { checkedBy: [2] } },
      approach:
        "The menu starts the app without the settings the installer wrote, so it fell back to the old folder. The folder is now part of the app itself.",
      related: ["moorage-next:5"],
      threads: [{ title: "Wrong threads on the desktop", agent: "Claude", state: "finished" }],
      pullRequests: [
        { number: 23, title: "Keep to our own folder", state: "merged", checks: "passing" },
      ],
      events: [
        released(3, "In this morning's version."),
        merged(28, 23),
        opened("Claude", 31, 23),
        started("Claude", 34, "Wrong threads on the desktop"),
        accepted("Robin", 35, "Drop everything else."),
        filed("Robin", 36),
      ],
    },
  },
  {
    number: 22,
    kind: "story",
    state: "done",
    title: "An item says in one sentence what happens next",
    area: "work",
    priority: "p1",
    size: "m",
    detail: {
      purpose: "Nobody has to work out whose turn it is.",
      problem: "An item had a state and eight buttons, and no word on which one to press.",
      requirements: [
        "One sentence says what the item waits for.",
        "At most two buttons stand beside it.",
      ],
      acceptance: [
        "Given an item that waits for a person, When it is opened, Then the sentence says so and the button is beside it.",
        "Given an item that is being built, When it is opened, Then the sentence says who builds it and how far it is.",
      ],
    },
    record: {
      feature: 20,
      goal: "plain-words",
      proof: {
        1: { kind: "picture", picture: NEXT_SENTENCE },
        2: { kind: "pull-request", number: 19 },
      },
      requirementLinks: { 1: { checkedBy: [1, 2] }, 2: { checkedBy: [1] } },
      pullRequests: [
        { number: 19, title: "What happens next", state: "merged", checks: "passing" },
      ],
      events: [
        done(170, "I read one line and knew what to do."),
        merged(230, 19),
        started("Claude", 290, "What happens next"),
        accepted("Robin", 500, "Yes, start here."),
        filed("Claude", 530, "One page for an item"),
      ],
    },
  },
  {
    number: 23,
    kind: "story",
    state: "released",
    title: "Hard questions are answered before the work starts",
    area: "work",
    priority: "p1",
    size: "m",
    detail: {
      purpose: "The person decides what may go wrong, not the agent that happens to find it.",
      problem: "An agent that meets an open question picks an answer, and nobody sees which.",
      requirements: [
        "A Story or Bug can hold a short list of answers, called its spec.",
        "The answers a person must agree to stand beside Accept.",
        "A changed answer keeps the old one and the reason.",
      ],
      acceptance: [
        "Given a Story with a spec, When a person accepts it, Then they have seen the lines they agree to.",
        "Given an answer that changed, When a person opens History, Then it shows both answers and why.",
      ],
    },
    record: {
      ask: { by: "Robin", words: "Ask me the hard thing first. Do not tell me afterwards." },
      feature: 20,
      proof: { 1: { kind: "pull-request", number: 24 }, 2: { kind: "pull-request", number: 24 } },
      spec: [
        {
          text: "A spec has at most eight lines, and a person has to agree to at most three.",
          agreed: true,
          proof: { kind: "commit", id: "f20e7b1" },
        },
        {
          text: "An item without hard questions has no spec, and nothing says that one is missing.",
          agreed: true,
          proof: { kind: "pull-request", number: 24 },
        },
        {
          text: "A line keeps its number when another one changes.",
          proof: { kind: "commit", id: "f20e7b1" },
        },
        {
          text: "A line that changes after it was agreed to is shown to the person again.",
          proof: { kind: "pull-request", number: 24 },
        },
      ],
      requirementLinks: { 1: { checkedBy: [1] }, 2: { checkedBy: [1] }, 3: { checkedBy: [2] } },
      notIncluded: ["Specs for Features"],
      pullRequests: [{ number: 24, title: "Specs", state: "merged", checks: "passing" }],
      events: [
        released(12, "In yesterday's version."),
        merged(40, 24),
        started("Claude", 80, "Answers before the work"),
        accepted("Robin", 82, "Yes, and keep it short."),
        filed("Claude", 530, "One page for an item"),
      ],
    },
  },
  {
    number: 24,
    kind: "story",
    state: "in_progress",
    title: "Every promise of an item shows its proof",
    area: "work",
    priority: "p1",
    size: "m",
    detail: {
      purpose: "A person can see that something works without trying it out.",
      problem: "“Done” only says that an agent thinks so.",
      requirements: [
        "Each line under Finished when names its proof, or says that there is none yet.",
        "A picture opens in its place.",
        "A proof that no longer holds is taken away.",
      ],
      acceptance: [
        "Given a line with a picture, When a person chooses it, Then the picture shows under the line.",
        "Given a line without proof, When the item is opened, Then the line says that it is not proved yet.",
        "Given a proof from a commit that was undone, When the item is opened, Then the line is not proved any more.",
      ],
    },
    record: {
      ask: { by: "Robin", words: "Show me. I do not want to take your word for it." },
      feature: 20,
      proof: { 1: { kind: "commit", id: "b7e410d" }, 2: { kind: "commit", id: "b7e410d" } },
      tasks: [
        { title: "Show commits and pull requests as proof", state: "done" },
        { title: "Show pictures in their place", state: "done" },
        { title: "Say when there is no proof yet", state: "done" },
        {
          title: "Take away a proof whose commit was undone",
          state: "in-progress",
          what: "When a commit is no longer on the main branch, the lines it proved go back to not proved.",
          who: "Codex",
          proves: 3,
        },
      ],
      requirementLinks: { 1: { checkedBy: [2] }, 2: { checkedBy: [1] }, 3: { checkedBy: [3] } },
      approach:
        "A proof is kept with the commit it was made on. When that commit is no longer on the main branch, the line goes back to not proved.",
      related: ["moorage-next:23"],
      threads: [{ title: "Show the proof", agent: "Codex", state: "working" }],
      pullRequests: [
        { number: 28, title: "Proof under every line", state: "open", checks: "failing" },
      ],
      events: [
        note("Codex", 2, "Pictures open in their place now. One check still fails on the phone."),
        opened("Codex", 6, 28),
        started("Codex", 25, "Show the proof"),
        accepted("Robin", 27, "Yes."),
        filed("Claude", 530, "One page for an item"),
      ],
    },
  },
  {
    number: 25,
    kind: "story",
    state: "on_dev",
    title: "An item opens beside its list, over it, or on the whole page",
    area: "work",
    priority: "p2",
    size: "m",
    detail: {
      purpose: "A person goes through a list without losing their place.",
      problem: "Opening an item left the list, and coming back started at the top.",
      requirements: [
        "The app remembers which of the three a person chose last.",
        "Arrows go to the next and the previous item of the same list.",
      ],
      acceptance: [
        "Given an open item, When a person chooses the arrow, Then the next item of that list opens in its place.",
        "Given a choice of “over the list”, When another item is opened, Then it opens over the list too.",
      ],
    },
    record: {
      feature: 20,
      proof: { 1: { kind: "pull-request", number: 26 }, 2: { kind: "pull-request", number: 26 } },
      requirementLinks: { 1: { checkedBy: [2] }, 2: { checkedBy: [1] } },
      pullRequests: [
        { number: 26, title: "Three ways to open an item", state: "merged", checks: "passing" },
      ],
      events: [
        onDev(4),
        merged(8, 26),
        started("Claude", 47, "Three ways to open an item"),
        accepted("Robin", 50, "Yes, all three. I use each of them."),
        filed("Robin", 120, "One page for an item"),
      ],
    },
  },
  {
    number: 26,
    kind: "story",
    state: "landed",
    title: "What happened to an item can be read back",
    area: "work",
    priority: "p2",
    size: "s",
    detail: {
      purpose: "Months later it is still clear who decided what, and why.",
      problem: "The reason for a decision stays in a thread that nobody finds again.",
      requirements: ["A decision keeps the words it was made with."],
      acceptance: [
        "Given an item that was rejected, When a person opens History, Then it shows who rejected it and their words.",
      ],
    },
    record: {
      feature: 20,
      proof: { 1: { kind: "pull-request", number: 29 } },
      requirementLinks: { 1: { checkedBy: [1] } },
      pullRequests: [
        { number: 29, title: "Activity of an item", state: "merged", checks: "passing" },
      ],
      events: [
        merged(5, 29),
        started("Codex", 29, "Activity of an item"),
        accepted("Robin", 30, "Yes."),
        filed("Claude", 530, "One page for an item"),
      ],
    },
  },
  {
    number: 27,
    kind: "story",
    state: "proposed",
    title: "Two items about the same thing become one",
    area: "work",
    priority: "p3",
    size: "m",
    detail: {
      purpose: "Nothing is built twice.",
      problem: "The same wish gets written down again a few weeks later, in other words.",
      requirements: ["The item that stays names the one that went into it."],
      acceptance: [
        "Given two items about the same thing, When a person joins them, Then one stays and links to the other.",
      ],
    },
    record: {
      ask: { by: "Sam", words: "I think I have asked for this before." },
      feature: 20,
      needsSpec: "decides which item keeps its threads and its proof",
      events: [filed("Sam", 16, "One page for an item")],
    },
  },
  {
    number: 28,
    kind: "story",
    state: "rejected",
    title: "Items get points for how much work they are",
    area: "work",
    priority: "p3",
    size: "s",
    detail: {
      purpose: "Work can be added up over weeks.",
      problem: "Sizes such as S and L can't be added.",
      requirements: ["An item has a number from 1 to 13."],
      acceptance: [
        "Given five finished items, When a person looks at the week, Then it shows the sum of their points.",
      ],
    },
    record: {
      ask: { by: "Sam", words: "Other tools have them." },
      feature: 20,
      events: [
        rejected(300, "We would talk about points instead of the work. A size is enough."),
        filed("Sam", 340),
      ],
    },
  },
  {
    number: 30,
    kind: "feature",
    state: "accepted",
    title: "Moorage Next has its own phone and desktop apps",
    area: "apps",
    priority: "p1",
    size: "l",
    detail: {
      purpose: "Work goes on from wherever a person is.",
      problem: "The app only ran in a browser on the computer it was installed on.",
      requirements: [
        "The phone app is installed like any other app.",
        "The desktop app opens with a double click.",
        "Both show the same work at the same time.",
      ],
      acceptance: [],
    },
    record: {
      ask: { by: "Robin", words: "I want to answer from the sofa." },
      requirementLinks: { 1: { coveredBy: 31 }, 2: { coveredBy: 32 }, 3: { coveredBy: 33 } },
      included: ["Android phones", "iPhones and iPads", "Linux, Mac and Windows"],
      notIncluded: ["Watches", "Running agents on the phone itself"],
      events: [
        note("Claude", 14, "The last Story is released. Nothing is left to build."),
        accepted("Robin", 1100, "Yes, once the two apps get along."),
        filed("Robin", 1120, "Apps of our own"),
      ],
    },
  },
  {
    number: 31,
    kind: "story",
    state: "done",
    title: "The phone app is installed under its own name",
    area: "apps",
    priority: "p1",
    size: "m",
    detail: {
      purpose: "The phone shows Moorage Next next to T3 Code, not instead of it.",
      problem: "Installing one phone app removed the other.",
      requirements: ["The phone treats the two as different apps."],
      acceptance: [
        "Given a phone with T3 Code, When Moorage Next is installed, Then both apps are on the phone.",
      ],
    },
    record: {
      feature: 30,
      proof: { 1: { kind: "pull-request", number: 15 } },
      requirementLinks: { 1: { checkedBy: [1] } },
      pullRequests: [
        { number: 15, title: "A phone app of our own", state: "merged", checks: "passing" },
      ],
      events: [
        done(360, "Both are on my phone."),
        merged(400, 15),
        started("Claude", 470, "A phone app of our own"),
        accepted("Robin", 1090, "Yes."),
        filed("Claude", 1110, "Apps of our own"),
      ],
    },
  },
  {
    number: 32,
    kind: "story",
    state: "done",
    title: "The desktop app opens with a double click",
    area: "apps",
    priority: "p2",
    size: "m",
    detail: {
      purpose: "Nobody types a command to start the app.",
      problem: "The app had to be started in a terminal that then stayed open.",
      requirements: ["The app is in the computer's menu, with its icon."],
      acceptance: [
        "Given the app is installed, When a person opens it from the menu, Then its window shows and no terminal does.",
      ],
    },
    record: {
      feature: 30,
      proof: { 1: { kind: "pull-request", number: 9 } },
      requirementLinks: { 1: { checkedBy: [1] } },
      pullRequests: [{ number: 9, title: "Desktop app", state: "merged", checks: "passing" }],
      related: ["moorage-next:21"],
      events: [
        done(700, "Starts in a second."),
        merged(760, 9),
        started("Codex", 860, "Desktop app"),
        accepted("Robin", 1090, "Yes."),
        filed("Claude", 1110, "Apps of our own"),
      ],
    },
  },
  {
    number: 33,
    kind: "story",
    state: "released",
    title: "The phone and the desktop show the same work",
    area: "apps",
    priority: "p1",
    size: "l",
    detail: {
      purpose: "A thread started at the desk goes on from the phone.",
      problem: "Each app had a list of its own.",
      requirements: ["A change in one app shows in the other within a few seconds."],
      acceptance: [
        "Given both apps are open, When a thread gets an answer on the phone, Then the desktop shows the answer.",
        "Given a phone without a connection, When it is back, Then it shows what happened meanwhile.",
      ],
    },
    record: {
      feature: 30,
      proof: { 1: { kind: "pull-request", number: 22 }, 2: { kind: "commit", id: "38c6d1f" } },
      requirementLinks: { 1: { checkedBy: [1, 2] } },
      pullRequests: [
        { number: 22, title: "The same work everywhere", state: "merged", checks: "passing" },
      ],
      events: [
        released(14, "In yesterday's version."),
        merged(60, 22),
        started("Claude", 160, "The same work everywhere"),
        accepted("Robin", 600, "Yes, this is why I want the apps."),
        filed("Claude", 1110, "Apps of our own"),
      ],
    },
  },
  {
    number: 35,
    kind: "bug",
    state: "in_progress",
    title: "The checks fail when two of them run at the same time",
    area: "checks",
    priority: "p1",
    size: "m",
    detail: {
      purpose: "A check says the same thing however many others are running.",
      problem:
        "Two checks on one computer use the same temporary folder. One of them deletes what the other still needs, and main turns red for no reason.",
      requirements: ["Each check works in a folder of its own."],
      acceptance: [
        "Given two checks that start together, When both end, Then each gives the answer it gives alone.",
        "Given fifty runs in a row, When they end, Then none has failed without a reason.",
      ],
    },
    record: {
      ask: { by: "Sam", words: "It is red, I run it again, and it is green." },
      affects: "Every pull request that is checked while another one is.",
      goal: "main-green",
      proof: { 1: { kind: "commit", id: "c9f0a27" } },
      requirementLinks: { 1: { checkedBy: [1, 2] } },
      approach:
        "Each run makes its own temporary folder and removes only that one. A test starts two runs on purpose to keep it so.",
      threads: [{ title: "Checks that get in each other's way", agent: "Codex", state: "working" }],
      pullRequests: [
        { number: 30, title: "A folder for every check", state: "open", checks: "pending" },
      ],
      events: [
        opened("Codex", 2, 30),
        started("Codex", 11, "Checks that get in each other's way"),
        accepted("Robin", 13, "Yes, a red main stops everybody."),
        filed("Sam", 33),
      ],
    },
  },
  {
    number: 36,
    kind: "story",
    state: "accepted",
    title: "A failed check names the test that failed first",
    area: "checks",
    priority: "p2",
    size: "s",
    detail: {
      purpose: "A red main is understood from the list, without opening a log.",
      problem: "One broken test makes thirty others fail, and the list shows all of them.",
      requirements: ["The first failure stands on its own, above the others."],
      acceptance: [
        "Given a check with thirty failures, When a person opens it, Then the first one is on top with its message.",
      ],
    },
    record: {
      goal: "main-green",
      requirementLinks: { 1: { checkedBy: [1] } },
      related: ["moorage-next:35"],
      events: [accepted("Robin", 32, "Good idea."), filed("Claude", 34)],
    },
  },
  {
    number: 37,
    kind: "story",
    state: "done",
    title: "A change runs only the checks it needs",
    area: "checks",
    priority: "p2",
    size: "m",
    detail: {
      purpose: "A small change has its answer in minutes.",
      problem: "A changed word ran every test, and the long ones sometimes failed by chance.",
      requirements: ["The full set still runs every night."],
      acceptance: [
        "Given a change to one page, When its checks run, Then only the tests that use this page run.",
      ],
    },
    record: {
      goal: "main-green",
      proof: { 1: { kind: "pull-request", number: 8 } },
      pullRequests: [
        { number: 8, title: "Check what changed", state: "merged", checks: "passing" },
      ],
      events: [
        done(1190, "Four minutes instead of twenty."),
        merged(1260, 8),
        started("Claude", 1330, "Check what changed"),
        accepted("Robin", 1400, "Yes."),
        filed("Claude", 1420),
      ],
    },
  },
  {
    number: 38,
    kind: "story",
    state: "done",
    title: "The thread list shows at once, before it is up to date",
    area: "apps",
    priority: "p2",
    size: "m",
    detail: {
      purpose: "There is something to read the moment the app opens.",
      problem: "The app showed nothing until every computer had answered.",
      requirements: ["The list from last time shows first, and new threads are added to it."],
      acceptance: [
        "Given a computer that answers slowly, When the app opens, Then the list from last time shows right away.",
      ],
    },
    record: {
      goal: "opens-fast",
      proof: { 1: { kind: "pull-request", number: 11 } },
      requirementLinks: { 1: { checkedBy: [1] } },
      pullRequests: [
        { number: 11, title: "Start with the last list", state: "merged", checks: "passing" },
      ],
      events: [
        done(650, "Feels like it never closed."),
        merged(756, 11),
        started("Codex", 820, "Start with the last list"),
        accepted("Robin", 900, "Yes."),
        filed("Robin", 930),
      ],
    },
  },
  {
    number: 39,
    kind: "story",
    state: "done",
    title: "A page loads only what it shows",
    area: "apps",
    priority: "p1",
    size: "l",
    detail: {
      purpose: "The first page doesn't wait for pages nobody opened.",
      problem: "Opening the app loaded every page, also the ones for settings and usage.",
      requirements: ["A page that is not open is loaded when a person goes there."],
      acceptance: [
        "Given a new browser, When the app opens, Then it loads less than half of what it did before.",
      ],
    },
    record: {
      goal: "opens-fast",
      proof: { 1: { kind: "pull-request", number: 5 } },
      requirementLinks: { 1: { checkedBy: [1] } },
      pullRequests: [
        { number: 5, title: "Load pages when needed", state: "merged", checks: "passing" },
      ],
      events: [
        done(1180, "Much better on the phone."),
        merged(1240, 5),
        started("Claude", 1350, "Load pages when needed"),
        accepted("Robin", 1500, "Yes."),
        filed("Claude", 1520),
      ],
    },
  },
  {
    number: 40,
    kind: "feature",
    state: "proposed",
    title: "Start builds an item on its own",
    area: "runs",
    priority: "p1",
    size: "xl",
    detail: {
      purpose: "A person chooses Start and comes back to a question they can answer.",
      problem: "Every step today needs somebody who says “go on”.",
      requirements: [
        "Start makes the thread, the branch and the folder.",
        "The checks and a second agent look at the result before a person does.",
        "An agent that is stuck asks one clear question.",
      ],
      acceptance: [],
    },
    record: {
      ask: { by: "Robin", words: "I press Start and go for a walk." },
      requirementLinks: { 1: { coveredBy: 41 }, 2: { coveredBy: 42 }, 3: { coveredBy: 43 } },
      included: ["Stories and Bugs that are Ready"],
      notIncluded: ["Merging without a person"],
      related: ["moorage-next:45", "moorage-next:50"],
      events: [filed("Robin", 15, "Work that runs by itself")],
    },
  },
  {
    number: 41,
    kind: "story",
    state: "proposed",
    title: "Start makes everything the agent needs",
    area: "runs",
    priority: "p1",
    size: "m",
    detail: {
      purpose: "One click takes an item from Ready to being built.",
      problem: "Starting means making a thread and a branch, and pasting the item's text.",
      requirements: ["The agent gets the item's text, its spec and its proof so far."],
      acceptance: [
        "Given a Ready Story, When a person chooses Start, Then a thread builds it on a branch of its own.",
        "Given an item that is being built, When a person opens it, Then Start is gone and the thread is linked.",
      ],
    },
    record: {
      feature: 40,
      requirementLinks: { 1: { checkedBy: [1] } },
      events: [filed("Claude", 17, "Work that runs by itself")],
    },
  },
  {
    number: 42,
    kind: "story",
    state: "proposed",
    title: "The result is checked before a person is asked",
    area: "runs",
    priority: "p1",
    size: "m",
    detail: {
      purpose: "A person only looks at work that passes its checks.",
      problem: "A person finds the mistakes that a check would have found.",
      requirements: ["Another agent than the builder reads the change."],
      acceptance: [
        "Given a build whose checks fail, When it ends, Then the agent repairs it before anybody is asked.",
        "Given a build that passes, When it ends, Then a second agent has read it and its remarks are there.",
      ],
    },
    record: {
      feature: 40,
      requirementLinks: { 1: { checkedBy: [2] } },
      events: [filed("Claude", 17, "Work that runs by itself")],
    },
  },
  {
    number: 43,
    kind: "story",
    state: "proposed",
    title: "An agent that is stuck asks one clear question",
    area: "runs",
    priority: "p2",
    size: "s",
    detail: {
      purpose: "A stuck build costs a person one answer, not an hour of reading.",
      problem: "A stuck agent goes on trying, or stops and says nothing.",
      requirements: ["The question offers two or three answers to choose from."],
      acceptance: [
        "Given an agent that can't go on, When it asks, Then the question can be answered without opening the thread.",
      ],
    },
    record: {
      feature: 40,
      requirementLinks: { 1: { checkedBy: [1] } },
      related: ["moorage-next:51"],
      events: [filed("Claude", 17, "Work that runs by itself")],
    },
  },
  {
    number: 45,
    kind: "feature",
    state: "proposed",
    title: "A whole Milestone runs on its own",
    area: "runs",
    priority: "p2",
    size: "xl",
    detail: {
      purpose: "A person starts ten items with one click and merges them one by one.",
      problem: "Somebody has to know which items can be built at the same time.",
      requirements: [
        "Items that would get in each other's way wait for each other.",
        "One page shows what the run is doing and what is left.",
      ],
      acceptance: [],
    },
    record: {
      ask: { by: "Robin", words: "Run it overnight and show me in the morning." },
      requirementLinks: { 1: { coveredBy: 46 }, 2: { coveredBy: 47 } },
      included: ["Milestones of one Project"],
      notIncluded: ["Runs over several Products"],
      related: ["moorage-next:40"],
      events: [filed("Robin", 18, "Work that runs by itself")],
    },
  },
  {
    number: 46,
    kind: "story",
    state: "proposed",
    title: "Items that touch the same files wait for each other",
    area: "runs",
    priority: "p2",
    size: "l",
    detail: {
      purpose: "Two agents never undo each other's work.",
      problem: "Two changes to the same file have to be put together by hand.",
      requirements: ["The order can be seen before the run starts."],
      acceptance: [
        "Given two items that change the same page, When a run starts, Then the second waits until the first has landed.",
      ],
    },
    record: {
      feature: 45,
      events: [filed("Claude", 19, "Work that runs by itself")],
    },
  },
  {
    number: 47,
    kind: "story",
    state: "proposed",
    title: "A run shows what it is doing and what is left",
    area: "runs",
    priority: "p2",
    size: "m",
    detail: {
      purpose: "One look in the morning says how the night went.",
      problem: "Ten threads would have to be opened to find the one that stopped.",
      requirements: ["A run can be stopped, and goes on where it was."],
      acceptance: [
        "Given a run with one stuck item, When a person opens the run, Then that item is on top with its question.",
      ],
    },
    record: {
      feature: 45,
      events: [filed("Claude", 19, "Work that runs by itself")],
    },
  },
  {
    number: 48,
    kind: "bug",
    state: "done",
    title: "Every old thread is read before the app opens",
    area: "apps",
    priority: "p1",
    size: "s",
    detail: {
      purpose: "The app opens as fast after a year as on its first day.",
      problem: "The more threads there were, the longer the first page took.",
      requirements: [],
      acceptance: [
        "Given a thousand threads, When the app opens, Then it reads only those in the list.",
      ],
    },
    record: {
      ask: { by: "Sam", words: "It gets slower every week." },
      affects: "Everybody with more than a few hundred threads.",
      goal: "opens-fast",
      proof: { 1: { kind: "pull-request", number: 16 } },
      pullRequests: [
        { number: 16, title: "Read old threads later", state: "merged", checks: "passing" },
      ],
      events: [
        done(350, "Fast again."),
        merged(420, 16),
        started("Claude", 440, "Read old threads later"),
        accepted("Robin", 445, "Yes."),
        filed("Sam", 480),
      ],
    },
  },
  {
    number: 49,
    kind: "story",
    state: "proposed",
    title: "A long thread opens at its last message",
    area: "apps",
    priority: "p3",
    size: "s",
    detail: {
      purpose: "Opening a thread shows what is new.",
      problem: "A long thread loads from its start and then scrolls.",
      requirements: ["Older messages load when a person scrolls up."],
      acceptance: [
        "Given a thread with a thousand messages, When it opens, Then its last message shows within a second.",
      ],
    },
    record: {
      goal: "opens-fast",
      events: [filed("Sam", 38)],
    },
  },
  {
    number: 50,
    kind: "feature",
    state: "proposed",
    title: "One Inbox shows what needs you",
    area: "work",
    priority: "p1",
    size: "l",
    detail: {
      purpose: "A person looks in one place, and an empty list means that nothing waits.",
      problem: "Questions, red checks and merges wait in threads that nobody has open.",
      requirements: [
        "Everything that waits for a person is in one list.",
        "It can be answered from a phone.",
        "What is answered leaves the list everywhere.",
      ],
      acceptance: [],
    },
    record: {
      ask: { by: "Robin", words: "It waited for me since Tuesday and I had no idea." },
      goal: "nothing-waits",
      requirementLinks: { 1: { coveredBy: 51 }, 2: { coveredBy: 52 }, 3: { coveredBy: 53 } },
      included: ["Questions", "Checks that failed", "Pull requests that can be merged"],
      notIncluded: ["News that needs no answer"],
      related: ["moorage-next:40"],
      events: [filed("Robin", 21, "What needs me")],
    },
  },
  {
    number: 51,
    kind: "story",
    state: "proposed",
    title: "Everything that waits for a person is in one list",
    area: "work",
    priority: "p1",
    size: "m",
    detail: {
      purpose: "Nothing has to be looked for.",
      problem: "A question is only seen by somebody who opens its thread.",
      requirements: ["What has waited longest is on top."],
      acceptance: [
        "Given a question in one thread and a failed check in another, When a person opens the Inbox, Then both are there.",
      ],
    },
    record: {
      feature: 50,
      related: ["moorage-next:43"],
      events: [filed("Claude", 23, "What needs me")],
    },
  },
  {
    number: 52,
    kind: "story",
    state: "proposed",
    title: "A question can be answered from the phone",
    area: "work",
    priority: "p2",
    size: "m",
    detail: {
      purpose: "An agent doesn't wait until a person is back at the desk.",
      problem: "The phone says that something waits, and not what.",
      requirements: ["The answers to choose from are in the message itself."],
      acceptance: [
        "Given a question on the phone, When a person chooses an answer, Then the agent goes on with it.",
      ],
    },
    record: {
      feature: 50,
      requirementLinks: { 1: { checkedBy: [1] } },
      events: [filed("Claude", 23, "What needs me")],
    },
  },
  {
    number: 53,
    kind: "story",
    state: "proposed",
    title: "An answered question leaves the list everywhere",
    area: "work",
    priority: "p2",
    size: "s",
    detail: {
      purpose: "Nobody answers a question twice.",
      problem: "A question answered at the desk still shows on the phone.",
      requirements: ["An answer that came second is refused, and says who was first."],
      acceptance: [
        "Given a question on two devices, When it is answered on one, Then it is gone from the other.",
      ],
    },
    record: {
      feature: 50,
      events: [filed("Claude", 23, "What needs me")],
    },
  },
  {
    number: 54,
    kind: "bug",
    state: "proposed",
    title: "The thread list jumps while a person reads it",
    area: "apps",
    priority: "p2",
    size: "s",
    detail: {
      purpose: "A thread stays where it is until the person looks away.",
      problem: "A thread that gets an answer moves to the top, and the click lands on another one.",
      requirements: [],
      acceptance: [
        "Given the pointer is over the list, When a thread gets an answer, Then no thread moves.",
      ],
    },
    record: {
      ask: { by: "Sam", words: "I keep opening the wrong one." },
      affects: "Everybody with several threads running.",
      events: [filed("Sam", 10)],
    },
  },
  {
    number: 55,
    kind: "bug",
    state: "on_dev",
    title: "The phone shows a white edge in dark mode",
    area: "apps",
    priority: "p3",
    size: "s",
    detail: {
      purpose: "Dark mode is dark from edge to edge.",
      problem: "A thin white line stays at the bottom of the screen.",
      requirements: [],
      acceptance: ["Given dark mode, When any page is open on a phone, Then no edge is white."],
    },
    record: {
      affects: "Phones with a rounded screen.",
      proof: { 1: { kind: "commit", id: "1f8e5c3" } },
      related: ["moorage-next:30"],
      pullRequests: [{ number: 21, title: "Dark to the edge", state: "merged", checks: "passing" }],
      events: [
        onDev(46),
        merged(49, 21),
        started("Codex", 54, "Dark to the edge"),
        accepted("Robin", 56, "Yes."),
        filed("Robin", 90),
      ],
    },
  },
  {
    number: 56,
    kind: "bug",
    state: "rejected",
    title: "The window opens on the wrong screen",
    area: "apps",
    priority: "p3",
    size: "s",
    detail: {
      purpose: "The window opens where the person is looking.",
      problem: "With two screens, the window opens on the one it was closed on.",
      requirements: [],
      acceptance: [
        "Given two screens, When the app opens, Then its window is on the one with the pointer.",
      ],
    },
    record: {
      affects: "People with two screens.",
      events: [rejected(240, "That is meant. It opens where it was."), filed("Sam", 260)],
    },
  },
];

export const MOORAGE_NEXT_MILESTONES: ReadonlyArray<Milestone> = [
  {
    key: "a-day-of-work",
    title: "A day of work happens here",
    outcome: "Moorage Next is built in Moorage Next, from the first idea to the merge.",
    numbers: [10, 11, 12, 13, 14, 15, 16, 17, 20, 22, 23, 24, 25, 26, 27],
  },
  {
    key: "runs-unwatched",
    title: "Work goes on while nobody watches",
    outcome: "A person starts a Milestone in the evening and answers its questions in the morning.",
    numbers: [40, 41, 42, 43, 45, 46, 47, 50, 51, 52, 53],
  },
];

export const MOORAGE_NEXT_GOALS: ReadonlyArray<Goal> = [
  {
    key: "main-green",
    name: "Main stays green",
    why: "Every thread starts from main, so when it is broken, everybody waits.",
    measure: {
      kind: "number",
      target: 95,
      good: "over",
      unit: "%",
      source: "by counting how many checks of main passed in the last seven days",
      readings: weekly(4, 93, 94, 97, 98, 97, 98, 96, 96, 93, 91),
    },
    events: [
      {
        kind: "note",
        by: "Claude",
        hoursAgo: 33,
        words: "Seven of the last nine failures were two checks in each other's way.",
      },
      { kind: "set", by: "Robin", hoursAgo: 1620, thread: "What we care about" },
    ],
  },
  {
    key: "opens-fast",
    name: "The app opens fast",
    why: "It is opened dozens of times a day, often for one look.",
    measure: {
      kind: "number",
      target: 1,
      good: "under",
      unit: " s",
      source: "by opening the app every night on a slow phone",
      readings: weekly(6, 1.9, 1.9, 1.6, 1.6, 1.5, 1.2, 1.1, 0.9, 0.8, 0.8),
    },
    events: [
      {
        kind: "target",
        by: "Robin",
        hoursAgo: 900,
        target: { was: "under 1.5 s", now: "under 1 s" },
        words: "It can be as fast as a light switch.",
      },
      { kind: "set", by: "Robin", hoursAgo: 1620, thread: "What we care about" },
    ],
  },
  {
    key: "updates-in-a-day",
    name: "T3 Code's updates arrive within a day",
    why: "Moorage Next is built on T3 Code. The longer an update waits, the harder it is to take in.",
    measure: {
      kind: "number",
      target: 24,
      good: "under",
      unit: " hours",
      source: "by comparing the two repositories every night",
      readings: weekly(8, 20, 22, 31, 30, 38, 36, 45, 52, 58, 66),
    },
    events: [{ kind: "set", by: "Robin", hoursAgo: 1610, thread: "What we care about" }],
  },
  {
    key: "folders-stay-small",
    name: "Old folders don't fill the disk",
    why: "A full disk stops every thread on that computer at once.",
    measure: {
      kind: "number",
      target: 40,
      good: "under",
      unit: " GB",
      source: "by adding up the folders of finished threads every night",
      readings: weekly(7, 118, 126, 121, 112, 104, 97, 88, 79, 71, 62),
    },
    events: [
      {
        kind: "note",
        by: "Claude",
        hoursAgo: 340,
        words: "Most of what is left are folders with unsaved work. Nobody has decided about them.",
      },
      { kind: "set", by: "Robin", hoursAgo: 1600, thread: "What we care about" },
    ],
  },
  {
    key: "nothing-waits",
    name: "Nothing waits on you without you knowing",
    why: "An agent that waits for an answer nobody knows about has stopped working.",
    measure: {
      kind: "missing",
      needs: "A question doesn't keep when it was asked, so how long it waited can't be measured.",
    },
    events: [{ kind: "set", by: "Robin", hoursAgo: 190, thread: "What needs me" }],
  },
  {
    key: "plain-words",
    name: "The words are plain",
    why: "Anybody should be able to use the app without learning its language first.",
    measure: {
      kind: "by-hand",
      checks: [
        {
          hoursAgo: 72,
          by: "Robin",
          good: true,
          words: "Read every page aloud to somebody who had never seen the app. No questions.",
        },
        {
          hoursAgo: 410,
          by: "Robin",
          good: false,
          words: "“Surface” and “environment” mean nothing to anybody but us.",
        },
      ],
    },
    events: [{ kind: "set", by: "Robin", hoursAgo: 1620, thread: "What we care about" }],
  },
  {
    key: "picture-for-everything",
    name: "Every change comes with a picture",
    why: "A picture says faster than words what changed.",
    retired: true,
    measure: {
      kind: "by-hand",
      checks: [
        { hoursAgo: 800, by: "Robin", good: false, words: "Half of them showed nothing new." },
      ],
    },
    events: [
      {
        kind: "retired",
        by: "Robin",
        hoursAgo: 790,
        words: "Many changes have nothing to show. Proof is what counts.",
      },
      { kind: "set", by: "Robin", hoursAgo: 1620, thread: "What we care about" },
    ],
  },
];
