import { dictionary } from "./dictionary";
import type {
  EnvironmentId,
  WorkstreamStatus,
  WorkstreamBriefWriteResult,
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
  state: { briefs: Record<string, WorkstreamBrief | null>; briefErrors: Record<string, boolean> },
) {
  return {
    briefs: result ? dictionary(state.briefs, { [name]: result.brief }) : state.briefs,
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
