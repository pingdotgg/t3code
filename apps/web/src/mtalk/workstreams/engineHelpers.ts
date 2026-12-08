import { readWorkstreamTag, threadKey } from "@t3tools/client-runtime/mtalk/workstreams";
import { dictionary } from "./dictionary";
import type {
  EnvironmentId,
  WorkstreamStatus,
  WorkstreamBriefWriteResult,
  WorkstreamBriefReadResult,
  WorkstreamBrief,
  WorkstreamPlaceResult,
  WorkstreamDigest,
  WorkstreamThread,
} from "@t3tools/contracts";
export function chooseOrganizer(
  machines: readonly { id: EnvironmentId; status: WorkstreamStatus }[],
  operable: ReadonlySet<EnvironmentId>,
) {
  const ordered = machines
    .filter((m) => operable.has(m.id))
    .toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return (
    ordered.find((m) => m.status.state === "ready") ??
    ordered.find((m) => m.status.state === "paused")
  );
}
export function chunks<A>(values: readonly A[], size = 300): A[][] {
  const result: A[][] = [];
  for (let i = 0; i < values.length; i += size) result.push(values.slice(i, i + size));
  return result;
}
export function briefWriteState(
  name: string,
  result: WorkstreamBriefWriteResult | null,
  state: {
    briefs: Record<string, WorkstreamBrief | null>;
    briefErrors: Record<string, boolean>;
    briefRechecks?: ReadonlyMap<string, { remaining: number; nextAt: number; staleOnly?: boolean }>;
  },
  now = Date.now(),
) {
  const brief = result?.written
    ? result.brief
    : result
      ? newerBrief(state.briefs[name], result.brief)
      : undefined;
  return {
    briefs: brief !== undefined ? dictionary(state.briefs, { [name]: brief }) : state.briefs,
    briefRechecks:
      result && !result.written
        ? new Map(state.briefRechecks).set(name, { remaining: 3, nextAt: now + 30_000 })
        : new Map(state.briefRechecks),
    briefErrors: dictionary(state.briefErrors, {
      [name]: !result ? true : result.written ? false : (state.briefErrors[name] ?? false),
    }),
  };
}
export async function readDigestChunks<A, B>(
  values: readonly A[],
  read: (chunk: readonly A[]) => Promise<{ ok: true; value: B } | { ok: false }>,
  record: (chunk: readonly A[], value: B) => void,
) {
  for (const chunk of chunks(values)) {
    const result = await read(chunk);
    if (!result.ok) return false;
    record(chunk, result.value);
  }
  return true;
}

export function machineState(
  statuses: ReadonlyMap<EnvironmentId, WorkstreamStatus>,
  connected: readonly EnvironmentId[],
  operable: ReadonlySet<EnvironmentId>,
) {
  const machines = [...statuses].map(([id, status]) => ({ id, status }));
  const online = machines.filter((m) => connected.includes(m.id));
  const organizer = chooseOrganizer(online, operable);
  const display =
    chooseOrganizer(online, new Set(connected)) ??
    chooseOrganizer(machines, new Set(statuses.keys()));
  const fallback = online[0]?.status ?? machines[0]?.status ?? null;
  const status = display?.status ?? fallback;
  return {
    organizer: organizer?.id ?? null,
    organizerStatus: organizer?.status ?? null,
    status: status ? { ...status, placements: machines.flatMap((m) => m.status.placements) } : null,
    accounts: [...new Set(machines.flatMap((m) => m.status.accounts))],
  };
}
export class PlacementRunner {
  #signature: string | undefined;
  #nextAt = 0;
  async run(
    signature: string,
    now: number,
    place: () => Promise<WorkstreamPlaceResult | null>,
    onRan: (result: WorkstreamPlaceResult) => Promise<void>,
  ) {
    if (signature === this.#signature && now < this.#nextAt) return;
    this.#signature = signature;
    this.#nextAt = now + 120_000;
    const result = await place();
    this.#nextAt = result?.nextAt ?? now + 120_000;
    if (result?.ran) await onRan(result);
  }
}
export function briefContext(
  threads: readonly Pick<WorkstreamThread, "environmentId" | "threadId" | "title">[],
  digests: readonly WorkstreamDigest[],
  connected: readonly EnvironmentId[],
) {
  const available = threads.flatMap((t) =>
    connected.includes(t.environmentId)
      ? digests.filter((d) => d.environmentId === t.environmentId && d.threadId === t.threadId)
      : [],
  );
  return {
    digests: available,
    unavailable: threads
      .filter(
        (t) =>
          !available.some((d) => d.environmentId === t.environmentId && d.threadId === t.threadId),
      )
      .map((t) => ({ environmentId: t.environmentId, threadId: t.threadId, title: t.title })),
  };
}

export function newerBrief(
  cached: WorkstreamBrief | null | undefined,
  incoming: WorkstreamBrief | null,
) {
  return incoming && (!cached || incoming.writtenAt >= cached.writtenAt) ? incoming : cached;
}
export function briefReadState(
  name: string,
  id: EnvironmentId,
  result: WorkstreamBriefReadResult,
  state: {
    organizer: EnvironmentId | null;
    briefs: Record<string, WorkstreamBrief | null>;
    goals: Record<string, string | null>;
    briefMissing: ReadonlyMap<string, EnvironmentId>;
  },
) {
  const brief = newerBrief(state.briefs[name], result.brief);
  const briefMissing = new Map(state.briefMissing);
  if (id === state.organizer) {
    if (result.brief === null) briefMissing.set(name, id);
    else briefMissing.delete(name);
  }
  return {
    briefs:
      brief !== undefined || id === state.organizer
        ? dictionary(state.briefs, { [name]: brief ?? null })
        : state.briefs,
    goals: dictionary(state.goals, { [name]: result.goal ?? state.goals[name] ?? null }),
    briefMissing,
  };
}
export function briefDigestsReady(
  threads: readonly Pick<WorkstreamThread, "environmentId" | "threadId">[],
  state: {
    digests: readonly WorkstreamDigest[];
    digestMissing: ReadonlySet<string>;
    digestMachines: ReadonlyMap<EnvironmentId, "ready" | "failed">;
  },
  connected: readonly EnvironmentId[],
) {
  const loaded = new Set(state.digests.map(threadKey));
  return threads.every(
    (t) =>
      !connected.includes(t.environmentId) ||
      state.digestMachines.get(t.environmentId) === "failed" ||
      state.digestMissing.has(threadKey(t)) ||
      loaded.has(threadKey(t)),
  );
}

export function briefReadPlan(
  names: readonly string[],
  machines: readonly EnvironmentId[],
  connected: readonly EnvironmentId[],
  reads: ReadonlyMap<string, number>,
  retryAt: ReadonlyMap<string, number>,
  rechecks: ReadonlyMap<string, { remaining: number; nextAt: number; staleOnly?: boolean }>,
  now: number,
) {
  const pending = new Map([...rechecks].filter(([, r]) => r.remaining > 0 && now >= r.nextAt));
  const requests = machines
    .filter((id) => connected.includes(id) && now >= (retryAt.get(`b:${id}`) ?? 0))
    .map((id) => ({
      id,
      names: names.filter((name) => {
        const at = reads.get(JSON.stringify([id, name]));
        const recheck = pending.get(name);
        return at === undefined || (recheck && (!recheck.staleOnly || now - at >= 300_000));
      }),
    }))
    .filter((r) => r.names.length);
  const due = new Map(
    [...pending].filter(
      ([name, request]) =>
        requests.some((r) => r.names.includes(name)) ||
        (request.staleOnly &&
          !machines.some((id) => {
            if (!connected.includes(id)) return false;
            const at = reads.get(JSON.stringify([id, name]));
            return at === undefined || now - at >= 300_000;
          })),
    ),
  );
  const next = new Map(rechecks);
  for (const [name, request] of due)
    next.set(name, { ...request, remaining: request.remaining - 1, nextAt: now + 30_000 });
  return { requests, rechecks: next, due };
}

export function failBriefReads(
  reads: Map<string, number>,
  retryAt: Map<string, number>,
  id: EnvironmentId,
  remainingNames: readonly string[],
  now: number,
) {
  for (const name of remainingNames) reads.delete(JSON.stringify([id, name]));
  retryAt.set(`b:${id}`, now + 300_000);
}

/**
 * Threads sent to `place`. Placed threads stay as rule anchors and existing names even without a
 * digest (moved-away sources, older machines); unplaced ones need a digest to be sorted.
 */
export function placementInputThreads<
  T extends Pick<WorkstreamThread, "environmentId" | "threadId" | "tags">,
>(threads: readonly T[], digests: readonly Pick<WorkstreamDigest, "environmentId" | "threadId">[]) {
  const digested = new Set(digests.map(threadKey));
  return threads.filter(
    (t) => readWorkstreamTag(t.tags) !== undefined || digested.has(threadKey(t)),
  );
}
