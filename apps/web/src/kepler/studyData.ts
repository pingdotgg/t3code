import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { RoomExcerpt } from "@t3tools/client-runtime/research-room";
import {
  checks,
  emptyDraft,
  tasks,
  type Draft,
  type Study,
  type StudioSource,
  type Task,
} from "./manuscriptWorkflow";
import type { StudyFileKind } from "./studyFiles";

/** `next` only grows, so the number of a removed source is never given to another one. */
export type Shelf = { next: number; items: StudioSource[] };
export type Discussion = {
  history: RoomExcerpt[];
  question: string;
  ids: string[];
  team: string[];
  /** Its answers were written when source numbers still restarted every round. */
  earlierNumbers?: boolean;
};
export type ReviewEntry = { id: string; at: string; task: Task };
export type Version = { number: number; name: string; at: string; words: number; file: string };
export type Versions = {
  items: Version[];
  /** The version last written to Main.docx, and the text of that file. */
  main: { number: number; revision: string } | null;
};

type Loose = Record<string, unknown>;
const isObject = (value: unknown): value is Loose =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");
const isExcerpt = (value: unknown) =>
  isObject(value) && typeof value.title === "string" && typeof value.text === "string";
const isSource = (value: unknown): value is StudioSource =>
  isExcerpt(value) && typeof (value as Loose).id === "string";
export const isDraft = (value: unknown): value is Draft =>
  isObject(value) &&
  (["title", "body", "notes", "template", "artifact", "filename"] as const).every(
    (key) => typeof value[key] === "string",
  ) &&
  typeof value.guide === "string" &&
  Object.hasOwn(checks, value.guide) &&
  Array.isArray(value.sources) &&
  value.sources.every(isSource);
const isTask = (value: unknown): value is Task =>
  typeof value === "string" && Object.hasOwn(tasks, value);
const isStudy = (value: unknown): value is Study =>
  isObject(value) &&
  typeof value.id === "string" &&
  typeof value.at === "string" &&
  isTask(value.task) &&
  isDraft(value.draft) &&
  Array.isArray(value.decisions) &&
  isStrings(value.checked) &&
  Array.isArray(value.rounds) &&
  value.rounds.length > 0 &&
  value.rounds.every(
    (round) =>
      isObject(round) &&
      Array.isArray(round.jobs) &&
      round.jobs.length > 0 &&
      round.jobs.every((job) => isObject(job) && typeof job.id === "string"),
  );
const isDiscussion = (value: unknown): value is Discussion =>
  isObject(value) &&
  typeof value.question === "string" &&
  isStrings(value.ids) &&
  value.ids.length <= 4 &&
  isStrings(value.team) &&
  Array.isArray(value.history) &&
  value.history.every(isExcerpt);

const legacyScope = (study: EnvironmentProject) =>
  "kepler:sources:v1:" + study.environmentId + ":" + study.id;
function legacyItem(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null");
  } catch {
    return null;
  }
}

/**
 * Earlier versions kept a study in this browser and numbered sources by position. The manuscript's
 * own order goes first, so the [S1] markers already in its text keep pointing at the same source.
 */
function numberSources(shelf: readonly StudioSource[], attached: readonly StudioSource[]) {
  const refs = new Map<string, number>();
  for (const source of [...attached, ...shelf])
    if (!refs.has(source.id)) refs.set(source.id, refs.size + 1);
  const number = (source: StudioSource) => ({ ...source, ref: refs.get(source.id)! });
  return { next: refs.size + 1, items: shelf.map(number), attached: attached.map(number) };
}
function legacyStudy(study: EnvironmentProject) {
  const scope = legacyScope(study);
  const shelf = legacyItem(scope);
  const book = legacyItem(scope + ":studio:1");
  const draft = isObject(book) && isDraft(book.draft) ? book.draft : null;
  const numbered = numberSources(
    Array.isArray(shelf) ? shelf.filter(isSource) : [],
    draft?.sources ?? [],
  );
  const history = isObject(book) && Array.isArray(book.history) ? book.history.filter(isStudy) : [];
  return {
    shelf: numbered.next > 1 ? { next: numbered.next, items: numbered.items } : null,
    draft: draft && { ...draft, sources: numbered.attached },
    // Reviews keep the numbers their reviewers saw, which were positions in their own draft.
    history: history.map((review): Study => ({
      ...review,
      draft: { ...review.draft, sources: numberSources([], review.draft.sources).attached },
      rounds: review.rounds.map((round) => ({
        ...round,
        jobs: round.jobs.map(({ prompt: _, ...job }: (typeof round.jobs)[number] & Loose) => job),
      })),
    })),
  };
}

export const shelfFile: StudyFileKind<Shelf> = {
  name: "sources.json",
  empty: { next: 1, items: [] },
  parse: (data) =>
    isObject(data) &&
    typeof data.next === "number" &&
    Array.isArray(data.items) &&
    data.items.every((item) => isSource(item) && typeof item.ref === "number")
      ? { next: data.next, items: data.items }
      : null,
  legacy: (study) => legacyStudy(study).shelf,
};
export const draftFile: StudyFileKind<Draft> = {
  name: "draft.json",
  empty: emptyDraft,
  parse: (data) => (isDraft(data) ? data : null),
  legacy: (study) => legacyStudy(study).draft,
};
export const discussionFile: StudyFileKind<{ current: Discussion | null }> = {
  name: "discussion.json",
  empty: { current: null },
  parse: (data) =>
    isObject(data) && (data.current === null || isDiscussion(data.current))
      ? { current: data.current }
      : null,
  legacy: (study) => {
    const data = legacyItem("kepler:group:v1:" + study.environmentId + ":" + study.id);
    return isDiscussion(data) ? { current: { ...data, earlierNumbers: true } } : null;
  },
};
export const reviewsFile: StudyFileKind<{ items: ReviewEntry[] }> = {
  name: "reviews.json",
  empty: { items: [] },
  parse: (data) =>
    isObject(data) &&
    Array.isArray(data.items) &&
    data.items.every(
      (item) =>
        isObject(item) &&
        typeof item.id === "string" &&
        typeof item.at === "string" &&
        isTask(item.task),
    )
      ? { items: data.items }
      : null,
  legacy: (study) => {
    const items = legacyStudy(study).history.map(({ id, at, task }) => ({ id, at, task }));
    return items.length ? { items } : null;
  },
};
const reviewKinds = new Map<string, StudyFileKind<Study | null>>();
export function reviewFile(id: string): StudyFileKind<Study | null> {
  let kind = reviewKinds.get(id);
  if (!kind) {
    kind = {
      name: "reviews/" + id.replaceAll(/[^\w-]/gu, "_") + ".json",
      empty: null,
      parse: (data) => (isStudy(data) ? data : null),
      legacy: (study) => legacyStudy(study).history.find((review) => review.id === id) ?? null,
    };
    reviewKinds.set(id, kind);
  }
  return kind;
}
export const versionsFile: StudyFileKind<Versions> = {
  name: "versions.json",
  empty: { items: [], main: null },
  parse: (data) =>
    isObject(data) &&
    Array.isArray(data.items) &&
    data.items.every(
      (item) =>
        isObject(item) &&
        typeof item.number === "number" &&
        typeof item.name === "string" &&
        typeof item.at === "string" &&
        typeof item.words === "number" &&
        typeof item.file === "string",
    ) &&
    (data.main === null ||
      (isObject(data.main) &&
        typeof data.main.number === "number" &&
        typeof data.main.revision === "string"))
      ? (data as Versions)
      : null,
};

export const wordCount = (text: string) => (text.trim() ? text.trim().split(/\s+/u).length : 0);
