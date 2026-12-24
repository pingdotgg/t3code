import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  RUNTIME_MODE_ACTIVE_TURN_REASON,
  RUNTIME_MODE_CHANGED_ELSEWHERE_REASON,
} from "@t3tools/contracts/orchestrationV2";
import { isRuntimeModeAbove, type RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg, type M } from "gt-i18n";

import { scopedThreadKey } from "../environment/scoped.ts";
import { thrownErrorMessage } from "../errors/translatable.ts";
import type { SetThreadRuntimeModeInput } from "../operations/commands.ts";
import type { EnvironmentShellState } from "./environmentShells.ts";
import { type EnvironmentThreadShell, threadRuntimeIsActive } from "./models.ts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "./runtime.ts";

type PickedThread = Pick<EnvironmentThreadShell, "title" | "handoff" | "runtime" | "runtimeMode">;

interface ThreadPick {
  /** The thread's last save, this pick's or an earlier one's, until the server answers it. */
  unanswered: Promise<unknown> | undefined;
  readonly end: () => void;
}

/** The latest pick of each thread, until its composer lets go of it. */
const picks = new Map<string, ThreadPick>();

/** A run keeps its mode, and an older server ends it on a change. A held queue has no run. */
const runtimeModeCanChange = ({ runtime }: PickedThread) =>
  !threadRuntimeIsActive(runtime) || (runtime?.status === "queued" && runtime.activeRunId === null);

/**
 * Whether a send may go on though the save of its pick failed: a steer joins the running turn, whose
 * mode the server would not change. The composer keeps the pick for when the thread is idle.
 */
export const steersPastRuntimeModeRefusal = (
  dispatchMode: string | undefined,
  saved: AtomCommandResult<unknown, unknown>,
): boolean => {
  if (dispatchMode !== "steer" || saved._tag !== "Failure") return false;
  const error = squashAtomCommandFailure(saved);
  return error instanceof Error && error.message.endsWith(RUNTIME_MODE_ACTIVE_TURN_REASON);
};

/**
 * Saves a composer's pick on its thread, so every later turn runs with it. One stricter than the
 * thread is saved as soon as the thread can take it. A wider one is saved only as it is made: later
 * it could beat a stricter choice this client has not seen, so it waits for the next message, which
 * every client's send saves on the thread first.
 */
export function applyRuntimeModePick(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly threadRef: ScopedThreadRef;
  /** Null until a thread that is being created arrives. */
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<PickedThread | null>;
  readonly shellStateAtom: (
    environmentId: ScopedThreadRef["environmentId"],
  ) => Atom.Atom<Pick<EnvironmentShellState, "status" | "snapshot">>;
  readonly pick: RuntimeMode;
  /** The pick was held before the app restarted; one still followed is left alone. */
  readonly resumed?: boolean;
  readonly held: () => RuntimeMode | null | undefined;
  readonly release: () => void;
  readonly save: (command: {
    readonly environmentId: ScopedThreadRef["environmentId"];
    readonly input: SetThreadRuntimeModeInput;
  }) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly tell: (kind: "info" | "error", title: string, description: string) => void;
  readonly m: M;
}): void {
  const { registry, threadRef, pick, resumed = false, m } = input;
  const { environmentId, threadId } = threadRef;
  const key = scopedThreadKey(threadRef);
  const previous = picks.get(key);
  if (resumed && previous) return;
  previous?.end();
  const madeNow = !resumed && !previous?.unanswered;

  let first = true;
  let saving = false;
  let told: "info" | "error" | undefined;
  let waited = previous?.unanswered !== undefined;
  let pickedOver: RuntimeMode | undefined;
  let unsubscribe = () => {};
  const entry: ThreadPick = {
    unanswered: previous?.unanswered,
    end: () => {
      picks.delete(key);
      unsubscribe();
    },
  };
  let shown = { thread: null as PickedThread | null, fresh: false };
  const shownAtom = Atom.make((get) => {
    const thread = get(input.threadShellAtom(threadRef));
    const { status, snapshot } = get(input.shellStateAtom(environmentId));
    const listed = Option.getOrNull(snapshot)?.threads.find(({ id }) => id === threadId);
    // One update can reach the status before the thread, which then still shows its old mode. A
    // thread that is not listed, such as a subagent's, is read again for each live list.
    const fresh = status === "live" && (!listed || listed.runtimeMode === thread?.runtimeMode);
    if (thread !== shown.thread || fresh !== shown.fresh) shown = { thread, fresh };
    return shown;
  });
  const isLatest = () => picks.get(key) === entry;
  const release = () => {
    entry.end();
    if (input.held() === pick) input.release();
  };
  const tell = (kind: "info" | "error", title: string, description: string) => {
    if (told === "error" || told === kind) return;
    // After a wait, another thread can be on screen.
    const threadTitle = kind === "error" && waited && shown.thread?.title;
    told = kind;
    waited ||= kind === "info";
    input.tell(kind, title, threadTitle ? `${threadTitle}: ${description}` : description);
  };

  const save = async (expectedRuntimeMode: RuntimeMode) => {
    saving = true;
    const before = shown;
    const answer = input.save({
      environmentId,
      input: { threadId, runtimeMode: pick, expectedRuntimeMode },
    });
    entry.unanswered = answer;
    const result = await answer;
    entry.unanswered = undefined;
    saving = false;
    if (!isLatest()) return;
    const { thread } = registry.get(shownAtom);
    const movedToPick = thread?.runtimeMode === pick && pickedOver !== pick;
    if (result._tag === "Success" || movedToPick) return release();
    const detail = isAtomCommandInterrupted(result)
      ? m(msg("The connection dropped before this finished."))
      : (thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("Try again.")));
    // The thread is stricter than the pick by now, which may not show here yet.
    const changedElsewhere = detail === RUNTIME_MODE_CHANGED_ELSEWHERE_REASON;
    // Otherwise it was refused for a run this client had not seen yet, and waits for its end.
    if (changedElsewhere || thread === null || runtimeModeCanChange(thread)) {
      // A pick wider than the thread is not kept, as the next message would save it.
      const kept =
        !changedElsewhere &&
        thread?.handoff?.state !== "departed" &&
        !isRuntimeModeAbove(pick, thread?.runtimeMode ?? expectedRuntimeMode);
      tell(
        "error",
        m(msg("Could not change permissions")),
        kept ? m(msg`Your pick applies to your next message. ${{ detail }}`) : detail,
      );
      if (!kept) return release();
      // A stricter pick tries again on every change of the thread, also one during this save:
      // background work that refused it can end without a run.
      if (shown === before) return;
    }
    follow(registry.get(shownAtom));
  };

  const follow = ({ thread, fresh }: typeof shown) => {
    if (saving || !isLatest()) return;
    if (input.held() !== pick) return entry.end();
    if (thread === null) return;
    const mode = thread.runtimeMode;
    const canChange = runtimeModeCanChange(thread);
    pickedOver ??= mode;
    // The mode already chosen was tapped, with no other pick to go back from. On an old copy the
    // thread can be wider by now, so that tap waits for the live thread.
    if (first && !resumed && !previous && mode === pick) return fresh ? release() : undefined;
    // A pick made now is the latest choice, whatever is shown. Any other is compared with the
    // thread, and an old copy could hide a stricter choice made elsewhere.
    const latestChoice = first && madeNow;
    if (latestChoice && canChange) return void save(mode);
    if (!latestChoice && !fresh) return;
    if (mode === pick) return fresh ? release() : undefined;
    const wider = isRuntimeModeAbove(pick, mode);
    if (canChange && !wider) return void save(mode);
    if (wider && (resumed || mode !== pickedOver)) return release();
    tell(
      "info",
      wider
        ? m(msg("Permissions change with your next message"))
        : m(msg("Permissions change when this thread is idle")),
      m(msg("Until then this thread keeps its current permissions.")),
    );
  };

  const start = () => {
    entry.unanswered = undefined;
    if (!isLatest()) return;
    unsubscribe = registry.subscribe(shownAtom, follow, { immediate: true });
    first = false;
    // It may have ended during that first call, before there was a subscription to drop.
    if (!isLatest()) unsubscribe();
  };
  picks.set(key, entry);
  // Until an earlier pick's save is answered, the shown mode is not the one to compare with.
  if (entry.unanswered) void entry.unanswered.then(start);
  else start();
}
