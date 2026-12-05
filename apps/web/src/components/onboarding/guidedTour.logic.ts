/**
 * State and persistence for the first-thread mental-model tour. Kept free of React so the
 * progression, gating and storage can be tested without a browser.
 */

export const TOUR_STORAGE_KEY = "t3code:mental-model-tour:v1";
const TOUR_CHANGE_EVENT = "t3code:local_storage_change";

export type MentalModelConcept =
  | "environment"
  | "project"
  | "workspace"
  | "thread"
  | "turn"
  | "provider";

export const TOUR_STEPS = [
  { id: "provider", concepts: ["provider", "environment"] },
  { id: "thread", concepts: ["project", "thread"] },
  { id: "approval", concepts: ["turn"] },
  { id: "diff", concepts: ["workspace"] },
  { id: "preview", concepts: ["environment"] },
  { id: "pullRequest", concepts: ["thread"] },
] as const satisfies ReadonlyArray<{
  readonly id: string;
  readonly concepts: ReadonlyArray<MentalModelConcept>;
}>;

export type TourStepId = (typeof TOUR_STEPS)[number]["id"];
export type TourStatus = "active" | "dismissed" | "completed";

export interface TourProgress {
  readonly status: TourStatus;
  readonly stepIndex: number;
}

export type TourEvent =
  | { readonly type: "advance" }
  | { readonly type: "back" }
  | { readonly type: "dismiss" }
  | { readonly type: "complete" }
  | { readonly type: "reset" };

export const INITIAL_TOUR_PROGRESS: TourProgress = { status: "active", stepIndex: 0 };
export const LAST_TOUR_STEP_INDEX = TOUR_STEPS.length - 1;

export function clampStepIndex(stepIndex: number): number {
  if (!Number.isFinite(stepIndex)) return 0;
  return Math.min(LAST_TOUR_STEP_INDEX, Math.max(0, Math.trunc(stepIndex)));
}

export function reduceTourProgress(current: TourProgress, event: TourEvent): TourProgress {
  const reopening = current.status === "completed" && event.type === "back";
  if (current.status !== "active" && event.type !== "reset" && !reopening) {
    return current;
  }
  switch (event.type) {
    case "advance":
      return current.stepIndex >= LAST_TOUR_STEP_INDEX
        ? { status: "completed", stepIndex: LAST_TOUR_STEP_INDEX }
        : { status: "active", stepIndex: current.stepIndex + 1 };
    case "back":
      return { status: "active", stepIndex: clampStepIndex(current.stepIndex - 1) };
    case "dismiss":
      return { status: "dismissed", stepIndex: clampStepIndex(current.stepIndex) };
    case "complete":
      return { status: "completed", stepIndex: LAST_TOUR_STEP_INDEX };
    case "reset":
      return INITIAL_TOUR_PROGRESS;
  }
}

export function shouldShowTour(input: {
  readonly isFirstThread: boolean;
  readonly progress: TourProgress;
}): boolean {
  return input.isFirstThread && input.progress.status === "active";
}

export interface BasicTurnSignal {
  readonly latestRunCompletedAt: string | null;
  readonly latestVisibleMessageRole: "user" | "assistant" | "system" | null;
}

/** A run finished and the thread's latest visible message is the agent's reply. */
export function hasCompletedBasicTurn(signal: BasicTurnSignal): boolean {
  return signal.latestRunCompletedAt !== null && signal.latestVisibleMessageRole === "assistant";
}

export interface TourStorage {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
  readonly removeItem: (key: string) => void;
}

export function getTourStorage(): TourStorage | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

function isStoredProgress(value: unknown): value is TourProgress & { readonly version: 1 } {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.version === 1 &&
    (candidate.status === "active" ||
      candidate.status === "dismissed" ||
      candidate.status === "completed") &&
    typeof candidate.stepIndex === "number"
  );
}

export function parseTourProgress(raw: string | null): TourProgress | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isStoredProgress(parsed)) return null;
    return { status: parsed.status, stepIndex: clampStepIndex(parsed.stepIndex) };
  } catch {
    return null;
  }
}

export function readTourProgress(storage: TourStorage | undefined): TourProgress | null {
  if (storage === undefined) return null;
  try {
    return parseTourProgress(storage.getItem(TOUR_STORAGE_KEY));
  } catch {
    return null;
  }
}

export function writeTourProgress(
  storage: TourStorage | undefined,
  progress: TourProgress,
): void {
  if (storage === undefined) return;
  try {
    storage.setItem(
      TOUR_STORAGE_KEY,
      JSON.stringify({ version: 1, ...progress } satisfies TourProgress & { version: 1 }),
    );
    if (typeof window !== "undefined" && typeof CustomEvent !== "undefined") {
      window.dispatchEvent(
        new CustomEvent<{ key: string }>(TOUR_CHANGE_EVENT, { detail: { key: TOUR_STORAGE_KEY } }),
      );
    }
  } catch {
    // A full or blocked localStorage must never interrupt the tour's UI transition.
  }
}

export function removeTourProgress(storage: TourStorage | undefined): void {
  if (storage === undefined) return;
  try {
    storage.removeItem(TOUR_STORAGE_KEY);
    if (typeof window !== "undefined" && typeof CustomEvent !== "undefined") {
      window.dispatchEvent(
        new CustomEvent<{ key: string }>(TOUR_CHANGE_EVENT, { detail: { key: TOUR_STORAGE_KEY } }),
      );
    }
  } catch {
    // Dismissal stays local to this render when storage refuses the write.
  }
}
