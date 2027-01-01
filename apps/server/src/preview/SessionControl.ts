import { PreviewAutomationControlReason } from "@t3tools/contracts/previewAutomation";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class BrowserControlInterrupted extends Schema.TaggedError<BrowserControlInterrupted>()(
  "BrowserControlInterrupted",
  {
    message: Schema.String.pipe(
      Schema.withConstructorDefault(
        Effect.succeed("Browser control changed. Refresh the snapshot before trying again."),
      ),
    ),
    reason: PreviewAutomationControlReason.pipe(
      Schema.withConstructorDefault(Effect.succeed("interrupted" as const)),
    ),
  },
) {}

const settle = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    () => undefined,
  );

/** Reserves control immediately, but drains running work before the new owner can act. */
export class SessionControl {
  private _agentId: string | null;
  private readonly onGenerationChange: () => void;
  private readonly around: <A>(
    run: () => Promise<A>,
    agent: boolean,
    leavesPage: boolean,
  ) => Promise<A>;
  private tail: Promise<unknown> = Promise.resolve();
  private latestHuman: {
    entry: { viewerId: string; key: string; input: unknown; run: (input: never) => Promise<void> };
    result: Promise<void>;
  } | null = null;
  private pending: Promise<void> = Promise.resolve();
  private readonly handoff = new Set<Promise<void>>();
  private owner: string | null = null;
  private epoch = 0;
  private closed = false;

  constructor(
    agentId: string | null,
    onGenerationChange: () => void = () => {},
    /** Wraps each piece of work once its turn comes, so the page paints for it. */
    around: <A>(run: () => Promise<A>, agent: boolean, leavesPage: boolean) => Promise<A> = (run) =>
      run(),
  ) {
    this._agentId = agentId;
    this.onGenerationChange = onGenerationChange;
    this.around = around;
  }

  get agentId() {
    return this._agentId;
  }

  get controller() {
    return this.owner;
  }

  get isOpen() {
    return !this.closed;
  }

  get generation() {
    return this.epoch;
  }

  private enqueue<A>(run: () => Promise<A>, agent = false, leavesPage = false): Promise<A> {
    this.latestHuman = null;
    const result = this.tail.then(() => this.around(run, agent, leavesPage));
    this.tail = result.then(
      () => this.pending,
      () => this.pending,
    );
    return result;
  }

  /** An action can respond before its navigation commits, while later actions still wait. */
  track(work: Promise<unknown>) {
    this.pending = Promise.all([this.pending, settle(work)]).then(() => undefined);
  }

  /** Viewer input stays responsive, but control handoffs still drain its navigations. */
  trackUntilHandoff(work: Promise<unknown>) {
    const settled = settle(work).finally(() => {
      this.handoff.delete(settled);
    });
    this.handoff.add(settled);
  }

  assertOpen() {
    if (this.closed)
      throw new BrowserControlInterrupted({
        message: "This browser tab is closed.",
        reason: "closed",
      });
  }

  private changeOwner(owner: string | null) {
    this.latestHuman = null;
    this.owner = owner;
    this.epoch++;
    this.onGenerationChange();
  }

  private async action<A>(
    allowed: () => boolean,
    run: () => Promise<A>,
    deadlineMs?: number,
    leavesPage = false,
  ) {
    this.assertOpen();
    if (!allowed())
      throw new BrowserControlInterrupted({ message: "You do not control this browser tab." });
    const epoch = this.epoch;
    // Only agents act while nobody controls the tab.
    const agent = this.owner === null;
    return this.enqueue(
      async () => {
        this.assertOpen();
        if (epoch !== this.epoch || !allowed()) throw new BrowserControlInterrupted();
        if (deadlineMs !== undefined && performance.now() >= deadlineMs) {
          throw new DOMException(
            "This browser request expired before it could start.",
            "TimeoutError",
          );
        }
        return run();
      },
      agent,
      leavesPage,
    );
  }

  agentMayAct(agentId: string) {
    return this._agentId === null || this._agentId === agentId;
  }

  /** Releases ownership when the owning provider session ends; returns true if cleared. */
  releaseAgent(expectedAgentId?: string): boolean {
    if (this._agentId === null) return false;
    if (expectedAgentId !== undefined && this._agentId !== expectedAgentId) return false;
    this._agentId = null;
    return true;
  }

  /** Claims an unowned tab for a live agent session while no human or other agent holds it. */
  claimAgent(agentId: string): boolean {
    if (this.closed || this.owner !== null) return false;
    if (this._agentId !== null && this._agentId !== agentId) return false;
    this._agentId = agentId;
    return true;
  }

  /** `leavesPage` says the work navigates away, so it needs nothing from the page shown now. */
  agent<A>(agentId: string, run: () => Promise<A>, deadlineMs?: number, leavesPage = false) {
    if (!this.agentMayAct(agentId))
      return Promise.reject(
        new BrowserControlInterrupted({
          message: "This tab belongs to another agent.",
          reason: "agentMismatch",
        }),
      );
    if (this.owner !== null)
      return Promise.reject(
        new BrowserControlInterrupted({
          message: "A human controls this tab.",
          reason: "humanControl",
        }),
      );
    return this.action(
      () => this.agentMayAct(agentId) && this.owner === null,
      run,
      deadlineMs,
      leavesPage,
    );
  }

  agentCanActNow(agentId: string) {
    return this.agentMayAct(agentId) && this.owner === null;
  }

  /** Read without control or queueing so agents can observe without delaying human input. */
  observe<A>(run: () => Promise<A>) {
    this.assertOpen();
    return this.around(run, true, false);
  }

  system<A>(run: () => Promise<A>) {
    this.assertOpen();
    return this.enqueue(async () => {
      this.assertOpen();
      return run();
    });
  }

  human<A>(viewerId: string, run: () => Promise<A>) {
    return this.action(() => this.owner === viewerId, run);
  }

  /**
   * Merge into only adjacent waiting work with the same key; the running action and
   * intervening actions keep their order. Work sharing a key must share its input type.
   */
  humanLatest<A>(
    viewerId: string,
    key: string,
    input: A,
    run: (input: A) => Promise<void>,
    merge: (waiting: A, next: A) => A = (_waiting, next) => next,
  ): Promise<void> {
    if (this.closed || this.owner !== viewerId) return this.human(viewerId, () => run(input));
    const latest = this.latestHuman;
    if (latest?.entry.viewerId === viewerId && latest.entry.key === key) {
      latest.entry.input = merge(latest.entry.input as A, input);
      latest.entry.run = run;
      return latest.result;
    }
    const entry = { viewerId, key, input, run };
    const result = this.human(viewerId, async () => {
      if (this.latestHuman?.entry === entry) this.latestHuman = null;
      await entry.run(entry.input);
    });
    this.latestHuman = { entry, result };
    return result;
  }

  async take(viewerId: string) {
    this.assertOpen();
    if (this.owner !== null && this.owner !== viewerId) {
      throw new BrowserControlInterrupted({ message: "Another viewer controls this browser tab." });
    }
    if (this.owner !== viewerId) this.changeOwner(viewerId);
    return this.human(viewerId, async () => {});
  }

  async release(viewerId: string, afterDrain: () => Promise<void> = async () => {}) {
    this.assertOpen();
    if (this.owner !== viewerId) {
      throw new BrowserControlInterrupted({
        message: "Only the controlling viewer can release this browser tab.",
      });
    }
    this.changeOwner(null);
    await this.enqueue(async () => {
      await Promise.all(this.handoff);
      await afterDrain();
    });
  }

  async disconnect(viewerId: string, afterDrain?: () => Promise<void>) {
    if (!this.closed && this.owner === viewerId) await this.release(viewerId, afterDrain);
  }

  async close() {
    if (!this.closed) {
      this.closed = true;
      this.changeOwner(null);
    }
    await this.tail;
  }
}
