import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  BoardCardId,
  type BoardCard,
  boardWeeklyReport,
  type Project,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as BoardDocs from "./BoardDocs.ts";
import * as BoardService from "./BoardService.ts";

const id = (name: string) => BoardCardId.make(`card:${name}`);

const card = (name: string, fields: Partial<BoardCard> = {}) => ({
  id: id(name),
  title: name,
  column: "todo" as BoardCard["column"],
  parentCardId: null as BoardCardId | null,
  blockedBy: [] as Array<BoardCardId>,
  archivedAt: null as string | null,
  createdAt: "2026-11-01T00:00:00.000Z",
  completedAt: null as string | null,
  docPath: null as string | null,
  draft: false,
  moduleId: null as string | null,
  projectId: null,
  ...fields,
});

it("names files every system accepts", () => {
  assert.strictEqual(BoardDocs.docFileName('Fix: a/b "c" <d>?'), "Fix a b c d");
  assert.strictEqual(BoardDocs.docFileName("..."), "Untitled");
  assert.strictEqual(BoardDocs.docFileName("CON"), "CON_");
  assert.strictEqual(BoardDocs.docFileName("x".repeat(80)).length, 60);
});

it("places requirements, finished tasks and finished cards", () => {
  const pay = card("Take payments", { createdAt: "2026-11-03T00:00:00.000Z" });
  const design = card("Design", {
    parentCardId: pay.id,
    column: "done",
    completedAt: "2026-11-05T00:00:00.000Z",
  });
  const form = card("Form", {
    parentCardId: pay.id,
    blockedBy: [design.id],
    createdAt: "2026-11-02T00:00:00.000Z",
    column: "done",
    completedAt: "2026-11-04T00:00:00.000Z",
  });
  const email = card("Email", { parentCardId: pay.id });
  const ci = card("Upgrade CI", { column: "done" });
  const idea = card("Idea");
  const paths = BoardDocs.planDocPaths([pay, design, form, email, ci, idea], () => "Shop");
  assert.deepStrictEqual(Object.fromEntries(paths), {
    [ci.id]: "Shop/2026-11 Upgrade CI.md",
    [pay.id]: "Shop/2026-11 Take payments",
    // Numbered by when they were finished, not planned.
    [form.id]: "Shop/2026-11 Take payments/01 Form.md",
    [design.id]: "Shop/2026-11 Take payments/02 Design.md",
  });

  // A task keeps its number; a reopened one keeps its file.
  const renumbered = BoardDocs.planDocPaths(
    [
      pay,
      { ...design, docPath: "Shop/2026-11 Take payments/02 Design.md", title: "Design v2" },
      { ...form, column: "doing" as const, docPath: "Shop/2026-11 Take payments/01 Form.md" },
      { ...email, column: "done" as const, completedAt: "2026-11-01T00:00:00.000Z" },
    ],
    () => "Shop",
  );
  assert.deepStrictEqual(
    [renumbered.get(design.id), renumbered.get(form.id), renumbered.get(email.id)],
    [
      "Shop/2026-11 Take payments/02 Design v2.md",
      "Shop/2026-11 Take payments/01 Form.md",
      "Shop/2026-11 Take payments/03 Email.md",
    ],
  );

  // Same names get a number.
  const twins = BoardDocs.planDocPaths(
    [card("A", { column: "done" }), { ...card("a", { column: "done" }), id: id("other") }],
    () => "Shop",
  );
  assert.deepStrictEqual([...twins.values()], ["Shop/2026-11 A.md", "Shop/2026-11 a (2).md"]);

  // An archived card keeps its file, so a new card of the same name does not take it over.
  const archived = card("Fix login", {
    column: "done",
    archivedAt: "2026-11-10T00:00:00.000Z",
    docPath: "Shop/2026-11 Fix login.md",
  });
  const again = { ...card("Fix login", { column: "done" }), id: id("again") };
  assert.deepStrictEqual(
    BoardDocs.planDocPaths([archived, again], () => "Shop").get(again.id),
    "Shop/2026-11 Fix login (2).md",
  );
});

it("orders a requirement's tasks by what they wait on", () => {
  const later = card("later", { parentCardId: id("req"), blockedBy: [id("first")] });
  const first = card("first", { parentCardId: id("req"), createdAt: "2026-11-09T00:00:00.000Z" });
  assert.deepStrictEqual(
    BoardDocs.tasksInOrder([later, first], "card:req").map((task) => task.title),
    ["first", "later"],
  );
  // Planned together, so one time: the board lists them newest first, and the plan order holds.
  const a = card("a", { parentCardId: id("req") });
  const b = card("b", { parentCardId: id("req") });
  assert.deepStrictEqual(
    BoardDocs.tasksInOrder([b, a], "card:req").map((task) => task.title),
    ["a", "b"],
  );
});

it("files weeks under their Monday and reports what each finished", () => {
  assert.strictEqual(BoardDocs.mondayOf("2026-11-27"), "2026-11-23");
  assert.strictEqual(BoardDocs.mondayOf("2026-11-23"), "2026-11-23");
  assert.strictEqual(BoardDocs.mondayOf("2027-01-03"), "2026-12-28");
  const full = (name: string, fields: Partial<BoardCard>): BoardCard =>
    ({
      ...card(name),
      details: "",
      dueDate: null,
      pinned: false,
      sortOrder: null,
      threadIds: [],
      sideTaskId: null,
      updatedAt: "2026-11-01T00:00:00.000Z",
      executor: "agent",
      acceptance: "",
      summaryHeadline: null,
      autoAdvance: false,
      taskWorkspace: "worktree",
      startDate: null,
      startedAt: null,
      originCardId: null,
      addedByAgent: false,
      steps: [],
      ...fields,
    }) as BoardCard;
  const report = boardWeeklyReport({
    cards: [
      full("Payments", { column: "doing", dueDate: "2026-12-01" }),
      full("Design", {
        parentCardId: id("Payments"),
        column: "done",
        completedAt: "2026-11-25T10:00:00.000Z",
        summaryHeadline: "Hosted element",
      }),
      full("Form", { parentCardId: id("Payments"), column: "doing" }),
      full("Old", { column: "done", completedAt: "2026-11-10T10:00:00.000Z" }),
    ],
    weekStart: "2026-11-23",
    dayOf: (iso) => iso.slice(0, 10),
    groupOf: () => "Shop",
  });
  assert.include(report, "# Week of 2026-11-23 to 2026-11-29");
  assert.include(report, "## Finished (1)\n\n### Shop\n- **Payments › Design**: Hosted element");
  assert.include(report, "- Payments: 1/2 tasks done, 1 this week, due 2026-12-01");
  assert.include(report, "## Under way\n\n- Payments › Form");
  assert.include(report, "## Due next week\n\n- 2026-12-01: Payments");
  assert.notInclude(report, "Old");

  // Once the week is over, what stands today is not what stood then: it is left out.
  const past = boardWeeklyReport({
    cards: [
      full("Payments", { column: "doing", dueDate: "2026-12-01" }),
      full("Design", {
        parentCardId: id("Payments"),
        column: "done",
        completedAt: "2026-11-18T10:00:00.000Z",
      }),
      full("Form", { parentCardId: id("Payments"), column: "doing" }),
    ],
    weekStart: "2026-11-16",
    past: true,
    dayOf: (iso) => iso.slice(0, 10),
    groupOf: () => "Shop",
  });
  assert.include(past, "- Payments: 1 tasks done this week");
  assert.notInclude(past, "Under way");
  assert.notInclude(past, "Due next week");
});

it("keeps the user's notes", () => {
  const doc = BoardDocs.renderCardDoc({
    card: { id: id("x"), title: "X", executor: "agent", acceptance: "", completedAt: null },
    requirement: null,
    project: null,
    summaries: [],
    upstream: [],
    notes: "",
  });
  const edited = `${doc}Remember the refund case.\n`;
  assert.strictEqual(BoardDocs.notesOf(edited), "Remember the refund case.\n");
  assert.strictEqual(BoardDocs.notesOf("no notes here"), "");
});

const projectsLayer = Layer.mock(ProjectService.ProjectService)({
  getById: () => Effect.succeedSome({ title: "Shop" } as Project),
});

const boardLayer = BoardService.layer.pipe(
  Layer.provide(
    Layer.mock(ProjectionStore.ProjectionStoreV2)({ getThreadShell: () => Effect.succeed(null) }),
  ),
  Layer.provide(SecureRandom.layerWebCrypto),
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

it.layer(boardLayer)("BoardDocs", (it) => {
  it.effect("writes the library as the board changes and keeps notes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-board-docs-" });
        const work = yield* fs.makeTempDirectoryScoped({ prefix: "t3-board-work-" });
        yield* fs.writeFileString(path.join(work, "design.md"), "# Payments design\n");
        const board = yield* BoardService.BoardService;
        // On the live clock: the writer waits for the board to go quiet before it writes.
        yield* TestClock.withLive(
          Layer.build(
            BoardDocs.layer.pipe(
              Layer.provide(Layer.succeed(BoardService.BoardService, board)),
              Layer.provide(projectsLayer),
            ),
          ),
        );
        const settled = (cardId: BoardCardId, docPath: string | null) =>
          board.subscribeList().pipe(
            Stream.filter((result) =>
              result.cards.some((entry) => entry.id === cardId && entry.docPath === docPath),
            ),
            Stream.runHead,
          );

        yield* board.mutate({ type: "docs.setDir", dir });
        yield* board.mutate({
          type: "card.create",
          cardId: id("pay"),
          title: "Take payments",
          projectId: ProjectId.make("project:shop"),
        });
        const [design] = (yield* board.addTasks({
          requirementId: id("pay"),
          tasks: [
            { ref: "design", title: "Design doc" },
            { ref: "form", title: "Payment form", waitsOn: ["design"] },
          ],
        })) as [BoardCardId, BoardCardId];
        yield* board.complete({
          cardId: design,
          author: "agent",
          threadId: ThreadId.make("thread:agent"),
          summary: {
            headline: "Use the hosted payment element",
            did: "Wrote the design.",
            decisions: [{ decision: "Hosted element", reason: "No card data on our servers" }],
            openItems: "Refund flow",
          },
          outputs: [
            {
              path: path.join(work, "design.md"),
              title: "Payments design",
              doc: true,
              exists: true,
            },
          ],
          git: { commits: ["c4d5e6f", "7a8b9c0"], diffStat: { files: 3, added: 120, removed: 4 } },
        });
        const created = (yield* board.list()).cards.find((entry) => entry.id === id("pay"));
        const month = created?.createdAt.slice(0, 7) ?? "";
        const folder = `Shop/${month} Take payments`;
        yield* settled(design, `${folder}/01 Design doc.md`);

        const read = (relative: string) =>
          fs.readFileString(path.join(dir, ...relative.split("/")));
        const taskDoc = yield* read(`${folder}/01 Design doc.md`);
        assert.include(taskDoc, "> Use the hosted payment element");
        assert.include(taskDoc, "- **Hosted element**: No card data on our servers");
        assert.include(taskDoc, "Requirement: [Take payments](<README.md>)");
        assert.include(taskDoc, "- [Payments design](<outputs/design.md>)");
        assert.include(taskDoc, "## System record\n2 commits · 3 files +120 -4");
        const copy = yield* read(`${folder}/outputs/design.md`);
        assert.include(copy, "Copied from");
        assert.include(copy, "# Payments design");
        const readme = yield* read(`${folder}/README.md`);
        assert.include(readme, "1/2 tasks done");
        assert.include(readme, "- [x] [Design doc](<01 Design doc.md>)");
        assert.include(readme, "- [ ] Payment form · agent · Not started");
        assert.include(readme, "- Design doc: Refund flow");
        assert.include(yield* read("README.md"), "## Weekly reports");
        assert.include(
          yield* read("README.md"),
          `- [Take payments](<${folder}/README.md>) · In progress · 1/2`,
        );

        // The user's notes survive a rewrite, and a renamed requirement moves its folder.
        const file = path.join(dir, "Shop", `${month} Take payments`, "README.md");
        yield* fs.writeFileString(file, `${readme}Ask finance about refunds.\n`);
        yield* board.mutate({ type: "card.update", cardId: id("pay"), title: "Payments" });
        yield* settled(id("pay"), `Shop/${month} Payments`);
        const moved = yield* read(`Shop/${month} Payments/README.md`);
        assert.include(moved, "# Payments");
        assert.include(moved, "## Notes\nAsk finance about refunds.\n");
        assert.isTrue(
          yield* fs.exists(path.join(dir, "Shop", `${month} Payments`, "01 Design doc.md")),
        );
        assert.isFalse(yield* fs.exists(path.join(dir, "Shop", `${month} Take payments`)));

        // A finished card that gains a task becomes a folder, its file the folder's README,
        // and back again when the task goes; the notes travel along both ways.
        yield* board.mutate({
          type: "card.create",
          cardId: id("ship"),
          title: "Ship it",
          projectId: ProjectId.make("project:shop"),
        });
        yield* board.complete({
          cardId: id("ship"),
          author: "user",
          threadId: null,
          summary: undefined,
        });
        const lone = `Shop/${month} Ship it.md`;
        yield* settled(id("ship"), lone);
        yield* fs.writeFileString(
          path.join(dir, ...lone.split("/")),
          `${yield* read(lone)}Check the release notes.\n`,
        );
        const [follow] = (yield* board.addTasks({
          requirementId: id("ship"),
          tasks: [{ ref: "follow", title: "Follow up" }],
        })) as [BoardCardId];
        yield* settled(id("ship"), `Shop/${month} Ship it`);
        assert.include(yield* read(`Shop/${month} Ship it/README.md`), "Check the release notes.");
        assert.isFalse(yield* fs.exists(path.join(dir, ...lone.split("/"))));
        yield* board.mutate({ type: "card.archive", cardId: follow });
        yield* settled(id("ship"), lone);
        assert.include(yield* read(lone), "Check the release notes.");
      }),
    ),
  );
});
