import type {
  DesktopPreviewReviewPin,
  Iter8CreateNoteInput,
  Iter8Instance,
  Iter8Intent,
  Iter8Note,
  Iter8Page,
  Iter8ReviewSnapshot,
  Iter8Round,
  Iter8Session,
  Iter8Viewport,
  PreviewAnnotationPayload,
} from "@t3tools/contracts";
import { fileBasename } from "@t3tools/shared/path";

import type { Iter8BindingView } from "./Iter8ReviewBar";

export interface Iter8PageMatch {
  readonly page: Iter8Page;
  readonly path: string;
  /** Null when the server predates iter8 instances or did not name this page's. */
  readonly instance?: Iter8Instance | null;
}

export interface Iter8PathGroup {
  readonly path: string;
  readonly url: string;
  readonly notes: ReadonlyArray<Iter8NoteRow>;
}

export interface Iter8NoteRow {
  readonly note: Iter8Note;
  readonly label: string;
}

export type Iter8RoundStatus =
  | { kind: "none" }
  | { kind: "drafts"; count: number }
  | { kind: "sent"; roundId: string }
  | { kind: "resolved"; roundId: string }
  | { kind: "undelivered"; roundId: string };

export type Iter8SendAvailability =
  | { kind: "ready"; noteIds: ReadonlyArray<string>; attachOwnerId: string | null }
  | {
      kind: "blocked";
      reason: "no-drafts" | "choose-session" | "no-session" | "session-ended";
    };

/** Which agent session a round goes to, decided before the reviewer writes. */
export type Iter8Binding =
  | { kind: "bound"; ownerId: string; label: string }
  | { kind: "will-pair"; ownerId: string; label: string }
  | { kind: "choose"; sessions: ReadonlyArray<{ ownerId: string; label: string }> }
  | { kind: "none"; ownerEnded: boolean; command: string };

export type Iter8SessionStatus = "working" | "running" | "ended" | "done";

export interface Iter8SessionRow {
  readonly session: Iter8Session;
  readonly project: string;
  readonly status: Iter8SessionStatus;
  readonly pages: ReadonlyArray<{
    page: Iter8Page;
    paths: ReadonlyArray<string>;
    noteCount: number;
  }>;
  readonly openCount: number;
  readonly round: Iter8RoundStatus;
}

export type Iter8BodySegment =
  | { kind: "text"; text: string }
  | { kind: "page"; url: string; path: string };

function parsePageUrl(url: string): URL | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : null;
  } catch {
    return null;
  }
}

function pagePath(url: URL): string {
  return (url.pathname || "/") + url.search;
}

export function matchIter8Page(
  snapshot: Iter8ReviewSnapshot,
  url: string | null,
): Iter8PageMatch | null {
  const parsed = url === null ? null : parsePageUrl(url);
  if (parsed === null) return null;

  // Two iter8 homes can share a port pool, so the same address can name a page in each; only the
  // one whose service answers on that port takes writes.
  let readable: { page: Iter8Page; instance: Iter8Instance | null } | null = null;
  for (const page of snapshot.pages) {
    if (page.origin !== parsed.origin) continue;
    const instance = snapshot.instances?.find(({ id }) => id === page.instanceId) ?? null;
    if (page.served === true) return { page, path: pagePath(parsed), instance };
    const legacy = snapshot.instances === undefined || page.instanceId === undefined;
    if (readable === null && (legacy || instance?.canRead === true)) readable = { page, instance };
  }
  return readable === null ? null : { ...readable, path: pagePath(parsed) };
}

function notePath(note: Iter8Note): string {
  return note.path ?? "/";
}

export function groupNotesByPath(page: Iter8Page): ReadonlyArray<Iter8PathGroup> {
  const groups = new Map<string, Iter8NoteRow[]>();
  for (const [index, note] of page.notes.entries()) {
    const path = notePath(note);
    const row = { note, label: String(index + 1) };
    const notes = groups.get(path);
    if (notes === undefined) {
      groups.set(path, [row]);
    } else {
      notes.push(row);
    }
  }
  return Array.from(groups, ([path, notes]) => ({ path, url: page.origin + path, notes }));
}

function isResolved(note: Iter8Note): boolean {
  return note.status === "done" || note.status === "answered";
}

function roundStatusForPages(pages: ReadonlyArray<Iter8Page>): Iter8RoundStatus {
  let draftCount = 0;
  let newest: { page: Iter8Page; round: Iter8Round; time: number } | undefined;

  for (const page of pages) {
    draftCount += page.notes.filter((note) => note.status === "draft").length;
    for (const round of page.rounds) {
      const timestamp = Date.parse(round.createdAt);
      const time = Number.isNaN(timestamp) ? -Infinity : timestamp;
      if (newest === undefined || time > newest.time) {
        newest = { page, round, time };
      }
    }
  }

  if (draftCount > 0) return { kind: "drafts", count: draftCount };
  if (newest === undefined) return { kind: "none" };

  const { page, round } = newest;
  if (round.stage === "orphaned") return { kind: "undelivered", roundId: round.id };
  if (
    round.stage === "claimed" &&
    page.notes.every((note) => note.roundId !== round.id || isResolved(note))
  ) {
    return { kind: "resolved", roundId: round.id };
  }
  return { kind: "sent", roundId: round.id };
}

export function roundStatus(page: Iter8Page): Iter8RoundStatus {
  return roundStatusForPages([page]);
}

function sessionLabel(session: Iter8Session): string {
  return session.label.trim() || session.agent;
}

function trimTrailingSlashes(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") || "/" : path;
}

/** Owner ids repeat across iter8 homes, and only the page's own home can pair with it. */
export function pageSessions(
  snapshot: Iter8ReviewSnapshot,
  page: Iter8Page,
): ReadonlyArray<Iter8Session> {
  return snapshot.sessions.filter((session) => session.instanceId === page.instanceId);
}

export function pageBinding(
  snapshot: Iter8ReviewSnapshot,
  page: Iter8Page,
  threadCwd: string | null,
): Iter8Binding {
  const sessions = pageSessions(snapshot, page);
  const owner = sessions.find((session) => session.ownerId === page.ownerId);
  if (page.ownerId !== null && owner !== undefined && owner.state !== "gone") {
    return { kind: "bound", ownerId: owner.ownerId, label: sessionLabel(owner) };
  }
  const cwd = threadCwd === null ? null : trimTrailingSlashes(threadCwd);
  const candidates = sessions.filter(
    (session) =>
      session.state !== "gone" && cwd !== null && trimTrailingSlashes(session.cwd) === cwd,
  );
  const [only] = candidates;
  if (candidates.length === 1 && only !== undefined) {
    return { kind: "will-pair", ownerId: only.ownerId, label: sessionLabel(only) };
  }
  if (candidates.length > 1) {
    return {
      kind: "choose",
      sessions: candidates.map((session) => ({
        ownerId: session.ownerId,
        label: sessionLabel(session),
      })),
    };
  }
  return { kind: "none", ownerEnded: page.ownerId !== null, command: `iter8 attach ${page.id}` };
}

function chosenSession(binding: Iter8Binding, selected: string | null): string | null {
  return binding.kind === "choose" &&
    binding.sessions.some((session) => session.ownerId === selected)
    ? selected
    : null;
}

export function bindingView(
  binding: Iter8Binding,
  selected: string | null,
  onSelect: (ownerId: string) => void,
): Iter8BindingView {
  switch (binding.kind) {
    case "bound":
    case "will-pair":
      return { kind: binding.kind, label: binding.label };
    case "choose":
      return {
        kind: "choose",
        sessions: binding.sessions,
        selected: chosenSession(binding, selected),
        onSelect,
      };
    case "none":
      return { kind: "none", command: binding.command };
  }
}

export function sendAvailability(
  page: Iter8Page,
  binding: Iter8Binding,
  selected: string | null,
): Iter8SendAvailability {
  const noteIds = page.notes
    .filter((note) => note.status === "draft" && note.author.kind === "user")
    .map((note) => note.id);
  if (noteIds.length === 0) return { kind: "blocked", reason: "no-drafts" };
  switch (binding.kind) {
    case "bound":
      return { kind: "ready", noteIds, attachOwnerId: null };
    case "will-pair":
      return { kind: "ready", noteIds, attachOwnerId: binding.ownerId };
    case "choose": {
      const ownerId = chosenSession(binding, selected);
      return ownerId === null
        ? { kind: "blocked", reason: "choose-session" }
        : { kind: "ready", noteIds, attachOwnerId: ownerId };
    }
    case "none":
      return { kind: "blocked", reason: binding.ownerEnded ? "session-ended" : "no-session" };
  }
}

const sessionStatuses = {
  busy: "working",
  live: "running",
  gone: "ended",
} as const satisfies Record<Iter8Session["state"], Iter8SessionStatus>;

const pageKey = (instanceId: string | undefined, pageId: string) =>
  JSON.stringify([instanceId, pageId]);

export function sessionRows(snapshot: Iter8ReviewSnapshot): ReadonlyArray<Iter8SessionRow> {
  const pagesById = new Map(
    snapshot.pages.map((page) => [pageKey(page.instanceId, page.id), page]),
  );
  return snapshot.sessions.map((session) => {
    const pages = session.pageIds.flatMap((id) => {
      const page = pagesById.get(pageKey(session.instanceId, id));
      return page === undefined ? [] : [page];
    });
    const notes = pages.flatMap((page) => page.notes);
    const openCount = notes.filter((note) => !isResolved(note)).length;
    return {
      session,
      project: fileBasename(pages[0]?.projectRoot || session.cwd),
      status: notes.length > 0 && openCount === 0 ? "done" : sessionStatuses[session.state],
      pages: pages.map((page) => ({
        page,
        paths: [...new Set(["/", ...page.notes.map(notePath)])],
        noteCount: page.notes.length,
      })),
      openCount,
      round: roundStatusForPages(pages),
    };
  });
}

function pageInstance(page: Iter8Page): { instanceId?: string } {
  return page.instanceId === undefined ? {} : { instanceId: page.instanceId };
}

export function createNoteInput(
  page: Iter8Page,
  annotation: PreviewAnnotationPayload,
  idempotencyKey: string,
): Iter8CreateNoteInput | null {
  const { iter8, pageUrl } = annotation;
  const body = annotation.comment.trim();
  if (iter8 === undefined || body === "" || parsePageUrl(pageUrl)?.origin !== page.origin) {
    return null;
  }
  const { intent, anchor, viewport, theme } = iter8;
  return {
    pageId: page.id,
    intent,
    body,
    anchor,
    ...pageInstance(page),
    idempotencyKey,
    url: pageUrl,
    viewport,
    theme,
  };
}

/** A note about the whole visible viewport, for previews that cannot pick an element. */
export function regionNoteInput(
  page: Iter8Page,
  note: {
    intent: Iter8Intent;
    body: string;
    url: string;
    viewport: Iter8Viewport;
    theme: "light" | "dark";
    idempotencyKey: string;
  },
): Iter8CreateNoteInput | null {
  const body = note.body.trim();
  if (body === "" || parsePageUrl(note.url)?.origin !== page.origin) return null;
  return {
    pageId: page.id,
    intent: note.intent,
    body,
    region: { x: 0, y: 0, width: note.viewport.width, height: note.viewport.height },
    ...pageInstance(page),
    idempotencyKey: note.idempotencyKey,
    url: note.url,
    viewport: note.viewport,
    theme: note.theme,
  };
}

function pinAnchor(note: Iter8Note): Pick<DesktopPreviewReviewPin, "anchor"> {
  const { role, name, text } = note.anchor ?? {};
  const anchor = {
    ...(role === undefined ? {} : { role }),
    ...(name === undefined ? {} : { name }),
    ...(text === undefined ? {} : { text }),
  };
  return Object.keys(anchor).length === 0 ? {} : { anchor };
}

export function reviewPins(
  page: Iter8Page,
  path: string,
  focusNoteId: string | null,
): { pins: ReadonlyArray<DesktopPreviewReviewPin>; focusLabel: string | null } {
  const pins: DesktopPreviewReviewPin[] = [];
  let focusLabel: string | null = null;
  for (const [index, note] of page.notes.entries()) {
    if (notePath(note) !== path) continue;
    const label = String(index + 1);
    if (note.id === focusNoteId) focusLabel = label;
    if (note.selector.length > 0) {
      pins.push({
        label,
        selector: note.selector,
        resolved: isResolved(note),
        ...pinAnchor(note),
      });
    }
  }
  return { pins, focusLabel };
}

const openingDelimiters = new Map([
  [")", "("],
  ["]", "["],
  ["}", "{"],
]);

function trimLinkSuffix(candidate: string): string {
  const unmatchedClosers = new Map<string, number>();
  let end = candidate.length;
  while (end > 0) {
    const last = candidate.charAt(end - 1);
    if (!".,;!?".includes(last)) {
      const open = openingDelimiters.get(last);
      if (open === undefined) break;
      const unmatched =
        unmatchedClosers.get(last) ?? candidate.split(last).length - candidate.split(open).length;
      if (unmatched <= 0) break;
      unmatchedClosers.set(last, unmatched - 1);
    }
    end--;
  }
  return candidate.slice(0, end);
}

export function splitPageLinks(body: string, page: Iter8Page): ReadonlyArray<Iter8BodySegment> {
  const urlPattern = /(?<![\w+./:-])[a-z][a-z\d+.-]*:\/\/[^\s"'`<>]+/gi;
  const segments: Iter8BodySegment[] = [];
  let start = 0;
  for (const { 0: candidate, index } of body.matchAll(urlPattern)) {
    const url = trimLinkSuffix(candidate);
    const parsed = parsePageUrl(url);
    if (parsed?.protocol !== "http:" || parsed.origin !== page.origin) continue;

    if (index > start) segments.push({ kind: "text", text: body.slice(start, index) });
    segments.push({ kind: "page", url, path: pagePath(parsed) });
    start = index + url.length;
  }
  if (start < body.length) segments.push({ kind: "text", text: body.slice(start) });
  return segments;
}
