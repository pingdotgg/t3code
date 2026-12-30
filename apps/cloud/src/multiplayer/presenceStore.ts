import {
  CABRICODE_PRESENCE_TTL_SECONDS,
  type CabriCodePresenceState,
} from "@t3tools/contracts/cabricodeCloud";

export interface PresenceThread {
  readonly orgId: string;
  readonly environmentId: string;
  readonly threadId: string;
}

/** One session on one conversation. */
export interface PresenceEntry extends PresenceThread {
  readonly userId: string;
  readonly sessionId: string;
  readonly state: CabriCodePresenceState;
  readonly deviceLabel: string | undefined;
  /** Epoch milliseconds. */
  readonly updatedAt: number;
}

const TTL_MS = CABRICODE_PRESENCE_TTL_SECONDS * 1_000;
export const PRESENCE_LIMITS = {
  /** So that nobody pushes everyone else out by claiming to be everywhere. */
  user: 20,
  thread: 50,
  org: 2_000,
  total: 10_000,
} as const;

const threadKey = ({ orgId, environmentId, threadId }: PresenceThread) =>
  JSON.stringify(["thread", orgId, environmentId, threadId]);

/**
 * Bounded, and gone with the process. Each group is a set in the order its entries were last
 * refreshed, so its first is always the one to drop.
 * shortcut: in-process, like the issue stream; share it before running a second cloud process.
 */
export class PresenceStore {
  readonly #entries = new Map<string, PresenceEntry>();
  readonly #groups = new Map<string, Set<string>>();

  get size(): number {
    return this.#entries.size;
  }

  /** Groups that hold something, so that a test can see that none is left behind. */
  get groupCount(): number {
    return this.#groups.size;
  }

  put(entry: PresenceEntry): void {
    this.sweep(entry.updatedAt);
    const key = this.#key(entry, entry.sessionId);
    this.#remove(key);
    this.#entries.set(key, entry);
    for (const [group, limit] of this.#groupsOf(entry)) {
      const members = this.#groups.get(group) ?? new Set();
      this.#groups.set(group, members.add(key));
      if (members.size > limit) this.#remove(members.values().next().value!);
    }
    if (this.#entries.size > PRESENCE_LIMITS.total) this.#remove(this.#oldest()!);
  }

  remove(thread: PresenceThread, sessionId: string): void {
    this.#remove(this.#key(thread, sessionId));
  }

  /** Who is there, the longest silent first. */
  ofThread(thread: PresenceThread, now: number): ReadonlyArray<PresenceEntry> {
    this.sweep(now);
    return [...(this.#groups.get(threadKey(thread)) ?? [])].map((key) => this.#entries.get(key)!);
  }

  sweep(now: number): void {
    for (let key = this.#oldest(); key !== undefined; key = this.#oldest()) {
      if (this.#entries.get(key)!.updatedAt + TTL_MS > now) return;
      this.#remove(key);
    }
  }

  #oldest(): string | undefined {
    return this.#entries.keys().next().value;
  }

  #key(thread: PresenceThread, sessionId: string): string {
    return threadKey(thread) + sessionId;
  }

  #groupsOf(entry: PresenceEntry) {
    return [
      [JSON.stringify(["user", entry.userId]), PRESENCE_LIMITS.user],
      [threadKey(entry), PRESENCE_LIMITS.thread],
      [JSON.stringify(["org", entry.orgId]), PRESENCE_LIMITS.org],
    ] as const;
  }

  #remove(key: string): void {
    const entry = this.#entries.get(key);
    if (!entry) return;
    this.#entries.delete(key);
    for (const [group] of this.#groupsOf(entry)) {
      const members = this.#groups.get(group);
      members?.delete(key);
      if (members?.size === 0) this.#groups.delete(group);
    }
  }
}
