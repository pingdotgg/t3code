import { dictionary } from "./dictionary";
import type {
  EnvironmentId,
  WorkstreamStatus,
  WorkstreamBriefWriteResult,
  WorkstreamBrief,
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
