import {
  type BoardCard,
  type BoardCardId,
  type BoardCardSummary,
  boardWeeklyReport,
  type ProjectId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ProjectService from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";
import * as BoardService from "./BoardService.ts";

/**
 * The document library: every requirement, task and finished card written out as Markdown in one
 * plain folder, so the user and any other AI client can read what was done and why. The database
 * is the source; the files are rendered from it, except each file's closing "## Notes" section,
 * which is the user's and survives every rewrite.
 */

const UNSORTED = "Unsorted";
const WEEKLY = "Weekly";
/** Weekly reports kept up to date, counting back from this week. */
const WEEKS_KEPT = 12;

/** The Monday of the week a day falls in. */
export function mondayOf(day: string): string {
  const date = DateTime.makeUnsafe(`${day}T00:00:00Z`);
  const weekday = (DateTime.toPartsUtc(date).weekDay + 6) % 7;
  return DateTime.formatIsoDateUtc(DateTime.subtract(date, { days: weekday }));
}
const DELETED = "_deleted";
const NOTES_HEADING = "## Notes";
const NAME_MAX = 60;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i;

/** A title as a file name every system accepts, at most 60 characters. */
export function docFileName(title: string): string {
  let name = title
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (name.length > NAME_MAX) name = name.slice(0, NAME_MAX).trim();
  name = name.replace(/[. ]+$/, "");
  if (name.length === 0) return "Untitled";
  return WINDOWS_RESERVED.test(name) ? `${name}_` : name;
}

type DocCard = Pick<
  BoardCard,
  | "id"
  | "title"
  | "column"
  | "parentCardId"
  | "blockedBy"
  | "archivedAt"
  | "createdAt"
  | "completedAt"
  | "docPath"
  | "projectId"
  | "draft"
  | "moduleId"
>;

/** A requirement's live tasks in the order they can be done: what they wait on first. */
export function tasksInOrder<T extends DocCard>(cards: ReadonlyArray<T>, requirementId: string) {
  const tasks = cards
    .filter(
      (card) => card.parentCardId === requirementId && card.archivedAt === null && !card.draft,
    )
    // The board lists newest first; turned around, tasks planned together keep their plan order.
    .toReversed()
    .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
  const ids = new Set(tasks.map((task) => task.id));
  const placed = new Set<string>();
  const ordered: Array<T> = [];
  while (ordered.length < tasks.length) {
    const next =
      tasks.find(
        (task) =>
          !placed.has(task.id) && task.blockedBy.every((id) => !ids.has(id) || placed.has(id)),
      ) ?? tasks.find((task) => !placed.has(task.id));
    if (next === undefined) break;
    placed.add(next.id);
    ordered.push(next);
  }
  return ordered;
}

const isRequirement = (card: DocCard, cards: ReadonlyArray<DocCard>) =>
  card.parentCardId === null &&
  cards.some(
    (entry) => entry.parentCardId === card.id && entry.archivedAt === null && !entry.draft,
  );

const sequenceOf = (docPath: string | null) => {
  const match = docPath
    ?.split("/")
    .at(-1)
    ?.match(/^(\d+) /);
  return match === undefined || match === null ? null : Number(match[1]);
};

/**
 * Where each card's document goes, relative to the library: a requirement gets a folder, each
 * finished task a numbered file in it (numbered by when it was first finished, then fixed), and a
 * finished card without tasks a file of its own. A reopened card keeps its file; archived cards
 * keep whatever they had.
 */
export function planDocPaths(
  cards: ReadonlyArray<DocCard>,
  groupOf: (card: DocCard) => string,
): Map<BoardCardId, string> {
  const paths = new Map<BoardCardId, string>();
  // Archived cards keep their files, so a new card with the same name gets a name of its own.
  const taken = new Set(
    cards.flatMap((card) =>
      card.archivedAt !== null && card.docPath !== null ? [card.docPath.toLowerCase()] : [],
    ),
  );
  const claim = (dir: string, stem: string, extension: string) => {
    for (let n = 1; ; n++) {
      const name = n === 1 ? `${stem}${extension}` : `${stem} (${n})${extension}`;
      const path = dir.length === 0 ? name : `${dir}/${name}`;
      if (!taken.has(path.toLowerCase())) {
        taken.add(path.toLowerCase());
        return path;
      }
    }
  };
  // A plan the user has not confirmed is not written down yet.
  const live = cards
    .filter((card) => card.archivedAt === null && !card.draft)
    .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (const card of live) {
    if (card.parentCardId !== null) continue;
    const group = docFileName(groupOf(card));
    const stem = `${card.createdAt.slice(0, 7)} ${docFileName(card.title)}`;
    if (isRequirement(card, cards)) {
      const folder = claim(group, stem, "");
      paths.set(card.id, folder);
      // A reopened task keeps its file and number.
      const done = tasksInOrder(cards, card.id).filter(
        (task) => task.column === "done" || task.docPath !== null,
      );
      // A task keeps its number; one finished for the first time takes the next free one.
      let next = Math.max(0, ...done.map((task) => sequenceOf(task.docPath) ?? 0)) + 1;
      const numbered = done
        .map((task) => ({ task, sequence: sequenceOf(task.docPath) }))
        .toSorted((a, b) =>
          a.sequence !== null && b.sequence !== null
            ? a.sequence - b.sequence
            : a.sequence !== null
              ? -1
              : b.sequence !== null
                ? 1
                : (a.task.completedAt ?? "").localeCompare(b.task.completedAt ?? ""),
        );
      for (const { task, sequence } of numbered) {
        const number = sequence ?? next++;
        paths.set(
          task.id,
          claim(folder, `${String(number).padStart(2, "0")} ${docFileName(task.title)}`, ".md"),
        );
      }
    } else if (card.column === "done" || card.docPath !== null) {
      paths.set(card.id, claim(group, stem, ".md"));
    }
  }
  return paths;
}

/** The user's part of a file: everything under its last "## Notes" heading. */
export function notesOf(existing: string | null): string {
  if (existing === null) return "";
  const at = existing.lastIndexOf(`\n${NOTES_HEADING}\n`);
  return at === -1 ? "" : existing.slice(at + NOTES_HEADING.length + 2);
}

const yaml = (fields: Record<string, string | null | undefined>) =>
  [
    "---",
    ...Object.entries(fields).flatMap(([key, value]) =>
      value === null || value === undefined || value.length === 0
        ? []
        : [`${key}: ${JSON.stringify(value)}`],
    ),
    "---",
  ].join("\n");

const link = (text: string, target: string) => `[${text.replace(/[[\]]/g, "")}](<${target}>)`;

const STATUS: Record<BoardCard["column"], string> = {
  todo: "Not started",
  doing: "In progress",
  review: "Waiting for review",
  done: "Done",
};

const section = (heading: string, body: string) =>
  body.trim().length === 0 ? [] : [`## ${heading}`, body.trim(), ""];

const decisionLines = (summary: BoardCardSummary) =>
  summary.decisions
    .map((entry) =>
      entry.reason.trim().length === 0
        ? `- **${entry.decision}**`
        : `- **${entry.decision}**: ${entry.reason.trim()}`,
    )
    .join("\n");

/** One line of what the system saw: branch, commits, size of the change, PRs, time taken. */
function factsLine(facts: BoardCardSummary["facts"]): string {
  if (facts === null) return "";
  const minutes = facts.durationMs === null ? null : Math.round(facts.durationMs / 60_000);
  return [
    facts.branch === null ? null : `Branch ${facts.branch}`,
    facts.commits.length === 0
      ? null
      : `${facts.commits.length} commit${facts.commits.length === 1 ? "" : "s"}`,
    facts.diffStat === null
      ? null
      : `${facts.diffStat.files} file${facts.diffStat.files === 1 ? "" : "s"} +${facts.diffStat.added} -${facts.diffStat.removed}`,
    ...facts.pullRequests.map(
      (pr) => `PR #${pr.number}${pr.state === null ? "" : ` (${pr.state})`}`,
    ),
    minutes === null
      ? null
      : minutes < 60
        ? `${minutes} min`
        : `${Math.floor(minutes / 60)} h ${minutes % 60} min`,
  ]
    .filter((part) => part !== null)
    .join(" · ");
}

/** Where a document output's kept copy goes, next to the card's file. */
function outputCopyName(output: { readonly path: string }): string {
  const name = output.path.split(/[\\/]/).at(-1) ?? "output";
  return docFileName(name.replace(/\.[^.]+$/, "")) + (name.match(/\.[^.]+$/)?.[0] ?? "");
}

const outputLines = (outputs: BoardCardSummary["outputs"], copiesDir: string) =>
  outputs
    .map((output) => {
      if (!output.exists) return `- \`${output.path}\` (not found when finished)`;
      return output.doc
        ? `- ${link(output.title, `${copiesDir}/${outputCopyName(output)}`)} (copy of \`${output.path}\`)`
        : `- \`${output.path}\``;
    })
    .join("\n");

const withNotes = (lines: ReadonlyArray<string>, notes: string) =>
  `${[...lines, NOTES_HEADING].join("\n")}\n${notes}`;

/** A finished task's or card's file: its newest summary, with older ones as one line each. */
export function renderCardDoc(input: {
  readonly card: Pick<BoardCard, "id" | "title" | "executor" | "acceptance" | "completedAt">;
  readonly requirement: Pick<BoardCard, "title"> | null;
  readonly project: string | null;
  /** Newest first. */
  readonly summaries: ReadonlyArray<BoardCardSummary>;
  readonly upstream: ReadonlyArray<{ readonly title: string; readonly file: string | null }>;
  readonly notes: string;
  /** Where this card's document copies sit, relative to its file. */
  readonly copiesDir?: string;
}): string {
  const [summary, ...older] = input.summaries;
  const facts = summary?.facts ?? null;
  const related = [
    ...(input.requirement === null
      ? []
      : [`Requirement: ${link(input.requirement.title, "README.md")}`]),
    ...(input.upstream.length === 0
      ? []
      : [
          `Upstream: ${input.upstream
            .map((entry) => (entry.file === null ? entry.title : link(entry.title, entry.file)))
            .join(", ")}`,
        ]),
  ];
  return withNotes(
    [
      yaml({
        card_id: input.card.id,
        summary_id: summary?.summaryId,
        project: input.project,
        requirement: input.requirement?.title,
        title: input.card.title,
        executor: input.card.executor,
        author: summary?.author,
        completed_at: input.card.completedAt,
        thread_id: summary?.threadId,
        branch: facts?.branch,
        commits: facts === null || facts.commits.length === 0 ? null : facts.commits.join(", "),
      }),
      "",
      `# ${input.card.title}`,
      "",
      ...(summary === undefined ? [] : [`> ${summary.headline}`, ""]),
      ...(related.length === 0 ? [] : [related.join("  \n"), ""]),
      ...(summary === undefined
        ? []
        : [
            ...section("What was done", summary.did),
            ...section("Decisions and why", decisionLines(summary)),
            ...section("Ruled out", summary.rejected),
            "## Left open",
            summary.openItems.trim().length === 0 ? "None" : summary.openItems.trim(),
            "",
          ]),
      ...section("Done when", input.card.acceptance),
      ...section("Outputs", outputLines(summary?.outputs ?? [], input.copiesDir ?? "outputs")),
      ...section("System record", factsLine(facts)),
      ...section(
        "Earlier summaries",
        older.map((entry) => `- ${entry.createdAt.slice(0, 10)}: ${entry.headline}`).join("\n"),
      ),
    ],
    input.notes,
  );
}

/** A requirement's README: status, its own summary once accepted, tasks, decisions, open items. */
function renderRequirementReadme(input: {
  readonly requirement: Pick<BoardCard, "id" | "title" | "column" | "dueDate" | "details">;
  readonly project: string | null;
  /** In the order they can be done. */
  readonly tasks: ReadonlyArray<
    Pick<BoardCard, "id" | "title" | "column" | "executor" | "summaryHeadline" | "blockedBy"> & {
      readonly file: string | null;
    }
  >;
  /** The requirement's own newest summary and each task's newest one. */
  readonly summaries: ReadonlyArray<BoardCardSummary>;
  readonly notes: string;
}): string {
  const { requirement, tasks } = input;
  const done = tasks.filter((task) => task.column === "done").length;
  const own = input.summaries.find((summary) => summary.cardId === requirement.id);
  const titleOf = new Map(tasks.map((task) => [task.id, task.title]));
  const newestOf = (cardId: string) => input.summaries.find((entry) => entry.cardId === cardId);
  const taskLines = tasks.map((task) => {
    const name = task.file === null ? task.title : link(task.title, task.file);
    const waiting = task.blockedBy.flatMap((id) => {
      const title = titleOf.get(id);
      const blocker = tasks.find((entry) => entry.id === id);
      return title === undefined || blocker?.column === "done" ? [] : [title];
    });
    const parts = [
      `- [${task.column === "done" ? "x" : " "}] ${name}`,
      task.executor === "human" ? "you" : "agent",
      task.column === "done" ? null : STATUS[task.column],
      waiting.length === 0 ? null : `waits on ${waiting.join(", ")}`,
      task.summaryHeadline,
    ];
    return parts.filter((part) => part !== null && part.length > 0).join(" · ");
  });
  const decisions = tasks.flatMap((task) => {
    const summary = newestOf(task.id);
    return summary === undefined || summary.decisions.length === 0
      ? []
      : [`### ${task.title}`, decisionLines(summary), ""];
  });
  const open = tasks.flatMap((task) => {
    const text = newestOf(task.id)?.openItems.trim() ?? "";
    return text.length === 0 ? [] : [`- ${task.title}: ${text.replace(/\n+/g, "; ")}`];
  });
  return withNotes(
    [
      yaml({ card_id: requirement.id, project: input.project, status: STATUS[requirement.column] }),
      "",
      `# ${requirement.title}`,
      "",
      [
        input.project,
        STATUS[requirement.column],
        requirement.dueDate === null ? null : `due ${requirement.dueDate}`,
        `${done}/${tasks.length} tasks done`,
      ]
        .filter((part) => part !== null)
        .join(" · "),
      "",
      ...(own === undefined
        ? section("About", requirement.details)
        : [`> ${own.headline}`, "", ...section("What was done", own.did)]),
      "## Tasks",
      ...taskLines,
      "",
      ...(decisions.length === 0 ? [] : ["## Decisions and why", "", ...decisions]),
      ...section("Left open", open.join("\n")),
      ...section(
        "Outputs",
        tasks
          .flatMap((task) =>
            (newestOf(task.id)?.outputs ?? [])
              .filter((output) => output.doc && output.exists)
              .map(
                (output) =>
                  `- ${link(output.title, `outputs/${outputCopyName(output)}`)} (from ${task.title})`,
              ),
          )
          .join("\n"),
      ),
    ],
    input.notes,
  );
}

/** The library's front page: how to read it, for people and other AI clients, and an index. */
function renderRootReadme(
  groups: ReadonlyArray<{
    readonly name: string;
    readonly entries: ReadonlyArray<{
      readonly title: string;
      readonly path: string;
      readonly status: string;
    }>;
  }>,
  weeks: ReadonlyArray<string> = [],
): string {
  return [
    "# Board documents",
    "",
    "T3 Code writes this folder from its board. Each requirement, task and finished card has a",
    "summary of what was done, what was decided and why, and what is left open.",
    "",
    "## How to read it",
    "",
    "- One folder per project. In it, a folder per requirement, named by the month it started and",
    "  its title, and a file per finished card that had no tasks.",
    "- Start a requirement at its `README.md`: status, tasks, every decision and what is still open.",
    "  Each finished task has its own file there, numbered in the order the tasks were finished.",
    "- The files are generated. Change summaries in T3 Code and the files follow. Only the",
    '  "## Notes" section at the end of a file is free to edit; it is kept on every rewrite.',
    "",
    "## Index",
    "",
    ...groups.flatMap((group) => [
      `### ${group.name}`,
      ...group.entries.map((entry) => `- ${link(entry.title, entry.path)} · ${entry.status}`),
      "",
    ]),
    ...(weeks.length === 0
      ? []
      : [
          "## Weekly reports",
          "",
          ...weeks.map((week) => `- ${link(`Week of ${week}`, `${WEEKLY}/${week}.md`)}`),
          "",
        ]),
  ].join("\n");
}

const DEBOUNCE = Duration.millis(400);

/** Keeps the document library in step with the board. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const board = yield* BoardService.BoardService;
    const projects = yield* ProjectService.ProjectService;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // What this process last wrote to each file, so an unchanged board writes nothing.
    const written = new Map<string, string>();
    // The cards' places as of the last pass, to tell a deleted card's file.
    let known = new Map<BoardCardId, string>();
    let rebuild = false;
    // What each file was last rendered from; the same inputs skip reading summaries again.
    const rendered = new Map<string, string>();

    const readText = (file: string) =>
      fs.readFileString(file).pipe(Effect.orElseSucceed(() => null));

    const writeDoc = Effect.fn("BoardDocs.writeDoc")(function* (
      file: string,
      render: (notes: string) => string,
    ) {
      const existing = yield* readText(file);
      const content = render(notesOf(existing));
      if (existing !== content) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, content);
      }
      written.set(file, content);
    });

    /**
     * Keeps a copy of a document the work produced, so it outlives its branch and worktree. Written
     * once: the copy is of the version the card was finished with.
     */
    const copyOutput = Effect.fn("BoardDocs.copyOutput")(function* (
      output: { readonly path: string },
      target: string,
      source: {
        readonly card: string;
        readonly branch: string | null;
        readonly commit: string | null;
      },
    ) {
      if (yield* fs.exists(target)) return;
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      if (/\.(md|markdown|txt)$/i.test(output.path)) {
        const text = yield* fs.readFileString(output.path);
        const from = [
          `Copied from \`${output.path}\``,
          source.branch === null ? null : `branch ${source.branch}`,
          source.commit === null ? null : `commit ${source.commit}`,
          `when "${source.card}" was finished.`,
        ]
          .filter((part) => part !== null)
          .join(", ");
        yield* fs.writeFileString(target, `<!-- ${from} -->\n\n${text}`);
      } else {
        yield* fs.copyFile(output.path, target);
      }
    });

    /** Moves a card's file or folder to where it now belongs, if it was somewhere else. */
    const move = Effect.fn("BoardDocs.move")(function* (from: string, to: string) {
      if (from === to || !(yield* fs.exists(from)) || (yield* fs.exists(to))) return;
      yield* fs.makeDirectory(path.dirname(to), { recursive: true });
      yield* fs.rename(from, to);
    });

    const sync = Effect.fn("BoardDocs.sync")(function* () {
      const force = rebuild;
      rebuild = false;
      if (force) {
        written.clear();
        rendered.clear();
      }
      const { cards, docsDir, modules } = yield* board.list();
      if (docsDir === null) return;
      const root = path.resolve(docsDir);
      const abs = (relative: string) => path.join(root, ...relative.split("/"));

      const titles = new Map<string, string | null>();
      for (const projectId of new Set(cards.flatMap((card) => card.projectId ?? []))) {
        const project = yield* projects
          .getById(projectId as ProjectId, { includeDeleted: true })
          .pipe(Effect.orElseSucceed(() => Option.none()));
        titles.set(
          projectId,
          Option.match(project, { onNone: () => null, onSome: (p) => p.title }),
        );
      }
      const projectOf = (card: Pick<BoardCard, "projectId">) =>
        card.projectId === null ? null : (titles.get(card.projectId) ?? null);
      // A module groups its cards; without one, their project does.
      const moduleNames = new Map(modules.map((module) => [module.id, module.name]));
      const groupOf = (card: Pick<BoardCard, "moduleId" | "projectId">) =>
        (card.moduleId === null ? undefined : moduleNames.get(card.moduleId)) ??
        projectOf(card) ??
        UNSORTED;
      const planned = planDocPaths(cards, (card) => groupOf(card as BoardCard));
      const byId = new Map(cards.map((card) => [card.id, card]));

      // A deleted card's file goes to _deleted, not away.
      for (const [cardId, docPath] of known) {
        if (byId.has(cardId)) continue;
        const name = docPath.split("/").at(-1) ?? docPath;
        yield* move(abs(docPath), path.join(root, DELETED, name));
      }

      // Move what changed place: requirement folders first, which carries their task files along.
      const stored = new Map(cards.map((card) => [card.id, card.docPath]));
      const ordered = cards.toSorted(
        (a, b) => Number(a.parentCardId !== null) - Number(b.parentCardId !== null),
      );
      for (const card of ordered) {
        const from = stored.get(card.id) ?? null;
        const to = planned.get(card.id);
        if (from === null || to === undefined || from === to) continue;
        const fromFile = from.endsWith(".md");
        if (fromFile !== to.endsWith(".md")) {
          // A card that gained tasks becomes a folder, and one that lost them a file again. Its
          // document moves along as the folder's README (or back), so the user's notes stay.
          yield* fromFile
            ? move(abs(from), abs(`${to}/README.md`))
            : move(abs(`${from}/README.md`), abs(to));
          continue;
        }
        yield* move(abs(from), abs(to));
        if (card.parentCardId === null) {
          for (const task of cards) {
            const taskFrom = stored.get(task.id) ?? null;
            if (task.parentCardId === card.id && taskFrom?.startsWith(`${from}/`)) {
              stored.set(task.id, `${to}${taskFrom.slice(from.length)}`);
            }
          }
        }
      }

      const fileName = (cardId: string) =>
        planned
          .get(cardId as BoardCardId)
          ?.split("/")
          .at(-1);
      const unchanged = (file: string, inputs: ReadonlyArray<unknown>) => {
        const signature = JSON.stringify(inputs);
        if (rendered.get(file) === signature) return true;
        rendered.set(file, signature);
        return false;
      };
      for (const [cardId, docPath] of planned) {
        const card = byId.get(cardId);
        if (card === undefined) continue;
        const requirementOf = card.parentCardId === null ? null : byId.get(card.parentCardId);
        const tasks = docPath.endsWith(".md") ? [] : tasksInOrder(cards, card.id);
        const related = [...card.blockedBy.map((id) => byId.get(id)), ...tasks];
        if (
          unchanged(docPath, [
            { ...card, docPath: null },
            requirementOf?.title,
            projectOf(card),
            related.map((entry) =>
              entry === undefined
                ? null
                : [entry.id, entry.title, entry.updatedAt, entry.column, fileName(entry.id)],
            ),
          ])
        ) {
          continue;
        }
        if (docPath.endsWith(".md")) {
          const { summaries } = yield* board.cardSummaries(card.id);
          const own = summaries.filter((summary) => summary.cardId === card.id);
          // A task's copies go in its requirement's outputs folder; a lone card's in its own.
          const copiesDir =
            card.parentCardId === null
              ? docPath.slice(0, -".md".length)
              : `${docPath.split("/").slice(0, -1).join("/")}/outputs`;
          const newest = own[0];
          for (const output of newest?.outputs ?? []) {
            if (!output.doc || !output.exists) continue;
            yield* copyOutput(output, abs(`${copiesDir}/${outputCopyName(output)}`), {
              card: card.title,
              branch: newest?.facts?.branch ?? null,
              commit: newest?.facts?.commits[0] ?? null,
            });
          }
          const requirement = card.parentCardId === null ? null : byId.get(card.parentCardId);
          yield* writeDoc(abs(docPath), (notes) =>
            renderCardDoc({
              card,
              requirement: requirement ?? null,
              project: projectOf(card),
              summaries: own,
              copiesDir:
                card.parentCardId === null
                  ? (docPath.split("/").at(-1) ?? "").slice(0, -".md".length)
                  : "outputs",
              upstream: card.blockedBy.flatMap((id) => {
                const upstream = byId.get(id);
                if (upstream === undefined) return [];
                // Another requirement lives in another folder: named, not linked.
                const sibling = upstream.parentCardId === card.parentCardId;
                return [{ title: upstream.title, file: sibling ? (fileName(id) ?? null) : null }];
              }),
              notes,
            }),
          );
        } else {
          const { summaries } = yield* board.cardSummaries(card.id);
          yield* writeDoc(abs(`${docPath}/README.md`), (notes) =>
            renderRequirementReadme({
              requirement: card,
              project: projectOf(card),
              tasks: tasksInOrder(cards, card.id).map((task) => ({
                ...task,
                file: fileName(task.id) ?? null,
              })),
              summaries,
              notes,
            }),
          );
        }
      }

      const groups = new Map<string, Array<{ title: string; path: string; status: string }>>();
      for (const card of cards) {
        const docPath = planned.get(card.id);
        if (docPath === undefined || card.parentCardId !== null) continue;
        const group = groupOf(card);
        const isFolder = !docPath.endsWith(".md");
        const done = tasksInOrder(cards, card.id).filter((task) => task.column === "done").length;
        const total = tasksInOrder(cards, card.id).length;
        const entries = groups.get(group) ?? [];
        entries.push({
          title: card.title,
          path: isFolder ? `${docPath}/README.md` : docPath,
          status: isFolder ? `${STATUS[card.column]} · ${done}/${total}` : STATUS[card.column],
        });
        groups.set(group, entries);
      }
      const index = [...groups]
        .toSorted(([a], [b]) => (a === UNSORTED ? 1 : b === UNSORTED ? -1 : a.localeCompare(b)))
        .map(([name, entries]) => ({
          name,
          entries: entries.toSorted((a, b) => b.path.localeCompare(a.path)),
        }));
      // A report for each recent week that finished something, and for this one.
      const zone = DateTime.zoneMakeLocal();
      const dayOf = (iso: string) => {
        const parts = DateTime.toParts(DateTime.setZone(DateTime.makeUnsafe(iso), zone));
        return `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
      };
      const thisWeek = mondayOf(dayOf(DateTime.formatIso(yield* DateTime.now)));
      const oldest = DateTime.formatIsoDateUtc(
        DateTime.subtract(DateTime.makeUnsafe(`${thisWeek}T00:00:00Z`), {
          weeks: WEEKS_KEPT - 1,
        }),
      );
      const weeks = [
        ...new Set([
          thisWeek,
          ...cards.flatMap((card) =>
            card.column === "done" && card.completedAt !== null && !card.draft
              ? [mondayOf(dayOf(card.completedAt))]
              : [],
          ),
        ]),
      ]
        .filter((week) => week >= oldest)
        .toSorted()
        .toReversed();
      for (const week of weeks) {
        const report = boardWeeklyReport({
          cards,
          weekStart: week,
          past: week < thisWeek,
          dayOf,
          groupOf: (card) => {
            const group = groupOf(card);
            return group === UNSORTED ? null : group;
          },
        });
        yield* writeDoc(abs(`${WEEKLY}/${week}.md`), (notes) => withNotes([report], notes));
      }

      const readme = path.join(root, "README.md");
      const content = renderRootReadme(index, weeks);
      if (written.get(readme) !== content) {
        yield* fs.makeDirectory(root, { recursive: true });
        yield* fs.writeFileString(readme, content);
        written.set(readme, content);
      }

      yield* board.setDocPaths(
        cards.flatMap((card) => {
          const next = planned.get(card.id) ?? (card.archivedAt === null ? null : card.docPath);
          return next === card.docPath ? [] : [{ cardId: card.id, docPath: next }];
        }),
      );
      known = new Map(
        cards.flatMap((card) => {
          const docPath = planned.get(card.id) ?? card.docPath;
          return docPath === null ? [] : [[card.id, docPath] as const];
        }),
      );
    });

    const changes = Stream.merge(
      board.subscribeList().pipe(Stream.map(() => undefined)),
      board.docsRebuilds().pipe(
        Stream.tap(() =>
          Effect.sync(() => {
            rebuild = true;
          }),
        ),
      ),
    );
    yield* forkParked(
      changes.pipe(
        Stream.debounce(DEBOUNCE),
        Stream.runForEach(() =>
          sync().pipe(
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) => {
                // Write everything on the next pass, so nothing half-written is taken as done.
                rebuild = true;
                return Effect.logWarning("board documents could not be written", { cause });
              },
            ),
          ),
        ),
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) => Effect.logWarning("board documents stopped", { cause }),
        ),
      ),
    );
  }),
);
