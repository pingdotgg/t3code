import * as DateTime from "effect/DateTime";

const MAX_SEEN = 4096;
const MAX_CATCHUP_THREADS = 5000;
const MAX_PENDING_SENDS = 500;
const EVENT_TTL_MS = 5 * 60 * 1000;
const APPROVALS = new Set(["command", "file-read", "file-change", "mcp-elicitation", "permission"]);
const timestamp = (value) => {
  if (value == null) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const n = Date.parse(value);
    return Number.isFinite(n) ? n : null;
  }
  try {
    const n = DateTime.toEpochMillis(value);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
};

export class WatchState {
  constructor(environmentId, emit, checkpoint = null, cancel = () => {}) {
    this.environmentId = environmentId;
    this.emit = emit;
    this.cancel = cancel;
    this.pending = new Map();
    this.sequence = undefined;
    this.pendingSequence = undefined;
    this.startedAt = checkpoint
      ? Math.max(checkpoint.initializedAt, Date.now() - 24 * 60 * 60 * 1000)
      : Date.now();
    this.snapshotReplay = false;
    this.initialized = !!checkpoint;
    this.syncing = true;
    this.catchupRuns = new Map();
    this.baselined = !!checkpoint;
    this.catchup = new Map();
    this.seen = new Set(checkpoint?.acknowledged?.slice(-MAX_SEEN) ?? []);
  }
  begin() {
    if (!this.initialized) {
      this.baselined = false;
      this.pending.clear();
      this.seen.clear();
    }
    this.syncing = true;
    this.pendingSequence = this.sequence;
    this.snapshotReplay = false;
    this.catchup.clear();
    this.catchupRuns.clear();
  }
  remember(id) {
    this.seen.add(id);
    if (this.seen.size > MAX_SEEN) this.seen.delete(this.seen.values().next().value);
  }
  event(thread, candidate, kind, at) {
    if (!candidate || !at || at < Date.now() - EVENT_TTL_MS) return;
    const eventId = `${kind}:${candidate}`;
    if (this.seen.has(eventId)) return;
    this.remember(eventId);
    this.emit({
      environmentId: this.environmentId,
      threadId:
        thread.lineage.relationshipToParent === "subagent"
          ? thread.lineage.rootThreadId
          : thread.id,
      eventId,
      kind,
      occurredAt: at,
    });
  }
  process(thread, baseline = false, runOnly = false) {
    if (!thread?.id || !thread.lineage?.rootThreadId) return;
    const root =
      thread.lineage.relationshipToParent !== "subagent" &&
      !thread.lineage.sideChat &&
      !thread.lineage.workflowStep;
    const runAt = timestamp(thread.latestRunCompletedAt);
    const runKind =
      root &&
      ["completed", "failed"].includes(thread.status) &&
      !thread.workflowRun &&
      !thread.latestRunBackgroundWake &&
      !thread.latestRunStopRequested
        ? thread.status
        : null;
    const req = thread.pendingRuntimeRequest;
    const reqKind =
      req?.kind === "user_input" ? "input" : APPROVALS.has(req?.kind) ? "approval" : null;
    const requestId = reqKind && req.id ? `${reqKind}:${req.id}` : null;
    const previous = !runOnly && this.pending.get(thread.id);
    if (previous && previous !== requestId) this.cancel(previous);
    if (!runOnly && requestId) {
      if (!this.pending.has(thread.id) && this.pending.size >= MAX_CATCHUP_THREADS)
        throw new Error("Pending request capacity exceeded");
      this.pending.set(thread.id, requestId);
    } else if (!runOnly) this.pending.delete(thread.id);
    if (baseline) {
      if (runKind && thread.latestRunId && runAt) this.remember(`${runKind}:${thread.latestRunId}`);
      if (reqKind && req.id) this.remember(`${reqKind}:${req.id}`);
    } else {
      if (runKind && (!this.snapshotReplay || runAt >= this.startedAt))
        this.event(thread, thread.latestRunId, runKind, runAt);
      const reqAt = timestamp(req?.createdAt);
      if (reqKind && (!this.snapshotReplay || reqAt >= this.startedAt))
        this.event(thread, req.id, reqKind, reqAt);
    }
  }
  item(item) {
    if (item.kind === "snapshot") {
      this.pendingSequence = item.snapshot.snapshotSequence;
      this.snapshotReplay = this.initialized;
      const threads = [...item.snapshot.threads, ...(item.snapshot.archivedThreads ?? [])];
      // On first start establish a baseline. On a replay gap compare the new snapshot
      // against previously observed IDs; older unseen records are intentionally suppressed.
      const baseline = !this.initialized && !this.baselined;
      for (const row of threads) {
        if (this.syncing && !baseline) this.buffer(row);
        else this.process(row, baseline);
      }
      if (baseline) this.baselined = true;
      return;
    }
    if (item.kind === "synchronized") {
      if (this.baselined) {
        for (const row of this.catchupRuns.values())
          this.process({ ...row, pendingRuntimeRequest: null }, false, true);
        for (const row of this.catchup.values()) this.process(row);
      }
      this.catchup.clear();
      this.catchupRuns.clear();
      this.sequence = this.pendingSequence;
      this.initialized = true;
      this.syncing = false;
      this.snapshotReplay = false;
      return;
    }
    if (Number.isSafeInteger(item.sequence)) {
      if (this.syncing) this.pendingSequence = item.sequence;
      else this.sequence = item.sequence;
    }
    if (item.kind === "thread.updated") {
      if (this.syncing) this.buffer(item.thread);
      else this.process(item.thread, !this.initialized);
    } else if (item.kind === "thread.removed") {
      if (this.syncing) this.catchup.delete(item.threadId);
      const pending = this.pending.get(item.threadId);
      if (pending) this.cancel(pending);
      this.pending.delete(item.threadId);
    }
  }
  buffer(row) {
    if (!row?.id) return;
    if (!this.catchup.has(row.id) && this.catchup.size >= MAX_CATCHUP_THREADS)
      throw new Error("Catch-up capacity exceeded");
    this.catchup.set(row.id, row);
    if (row.latestRunId && ["completed", "failed"].includes(row.status)) {
      if (!this.catchupRuns.has(row.latestRunId) && this.catchupRuns.size >= MAX_CATCHUP_THREADS)
        throw new Error("Catch-up capacity exceeded");
      this.catchupRuns.set(row.latestRunId, row);
    }
  }
}

export class Publisher {
  constructor(config, fetchImpl = fetch, acknowledge = () => {}) {
    this.config = config;
    this.fetch = fetchImpl;
    this.acknowledge = acknowledge;
    this.queue = new Map();
    this.running = false;
  }
  enqueue(event) {
    if (this.queue.has(event.eventId)) return;
    if (this.queue.size >= MAX_PENDING_SENDS) {
      console.error("Notification queue is full");
      return;
    }
    this.queue.set(event.eventId, event);
    void this.drain();
  }
  cancel(id) {
    this.queue.delete(id);
    if (this.currentId === id) this.currentAbort?.abort();
  }
  async drain() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.size) {
        const [id, event] = this.queue.entries().next().value;
        if (event.occurredAt < Date.now() - EVENT_TTL_MS) {
          this.queue.delete(id);
          continue;
        }
        let response;
        this.currentId = id;
        this.currentAbort = new AbortController();
        try {
          response = await this.fetch(this.config.pushUrl, {
            method: "POST",
            headers: {
              authorization: `Bearer ${this.config.publishToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify(event),
            signal: AbortSignal.any([AbortSignal.timeout(10000), this.currentAbort.signal]),
          });
        } catch {
          if (this.queue.has(id)) await new Promise((resolve) => setTimeout(resolve, 5000));
          continue;
        }
        if (!this.queue.has(id)) continue;
        if (response.ok) {
          await this.acknowledge(id);
          this.queue.delete(id);
          continue;
        }
        if (response.status === 409 || response.status === 429 || response.status >= 500) {
          await new Promise((resolve) => setTimeout(resolve, 5000));
          continue;
        }
        console.error(`Notification endpoint rejected an event (HTTP ${response.status})`);
        this.queue.delete(id);
      }
    } finally {
      this.running = false;
    }
  }
}

export function validateConfig(config) {
  for (const key of ["origin", "t3Token", "publishToken", "pushUrl", "environmentId"])
    if (typeof config[key] !== "string" || !config[key].trim())
      throw new Error(`Missing configuration: ${key}`);
  const origin = new URL(config.origin),
    push = new URL(config.pushUrl);
  const loopback = (url) => ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    !["http:", "https:"].includes(origin.protocol) ||
    !loopback(origin) ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash
  )
    throw new Error("T3 origin must be a loopback HTTP(S) origin");
  if (
    !(push.protocol === "https:" || (push.protocol === "http:" && loopback(push))) ||
    push.username ||
    push.password ||
    push.hash
  )
    throw new Error("Push URL must use HTTPS");
  return config;
}

// Persist only after a complete baseline has arrived, before processing replay/live events.
export async function acceptShellItem(state, item, saveBaseline) {
  if (item.kind === "synchronized" && !state.initialized) {
    if (!state.baselined) throw new Error("Shell synchronized without baseline");
    await saveBaseline();
  }
  state.item(item);
}

export function hasReadOnlyScope(session) {
  const scopes = session.permissions ?? session.scopes;
  return (
    session.authenticated === true &&
    Array.isArray(scopes) &&
    scopes.length === 1 &&
    scopes[0] === "orchestration:read"
  );
}
