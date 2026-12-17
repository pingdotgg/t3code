import type { ProjectPacket } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";

export type Clip = Extract<ProjectPacket, { kind: "render" }>;
type Status = Extract<ProjectPacket, { kind: "renderStatus" }>;
type Job = { clip: Clip; name: string; phase: Status["phase"]; percent: number };
type State = { incoming?: Job | undefined; outgoing?: Job | undefined };
export function busyJob(job: Job | undefined) {
  return job?.phase === "rendering" || job?.phase === "review";
}
export function createRoomRender(
  send: (packet: ProjectPacket) => void,
  resolve: (id: string) => Promise<FileSystemFileHandle>,
) {
  let state: State = {};
  let controller: AbortController | undefined;
  let validating: string | undefined;
  const listeners = new Set<() => void>();
  function patch(change: State) {
    state = { ...state, ...change };
    for (const listener of listeners) listener();
  }
  function report(clip: Clip, phase: Status["phase"], percent = 0) {
    try {
      send({ kind: "renderStatus", request: clip.request, phase, percent });
    } catch {
      /* A disconnect revokes the job. */
    }
  }
  function update(job: Job, phase: Status["phase"], percent = 0) {
    if (state.incoming?.clip !== job.clip) return;
    patch({ incoming: { ...job, phase, percent } });
    report(job.clip, phase, percent);
  }
  function decline() {
    const job = state.incoming;
    controller?.abort();
    controller = undefined;
    if (job && busyJob(job)) update(job, "declined");
  }
  function cancel() {
    const job = state.outgoing;
    patch({ outgoing: undefined });
    if (job && busyJob(job)) send({ kind: "cancelRender", request: job.clip.request });
  }
  async function source(clip: Clip) {
    const handle = await resolve(clip.id);
    const file = await handle.getFile();
    if (
      !/\.(webm|mov|mp4|m4v)$/i.test(file.name) ||
      file.size !== clip.size ||
      file.lastModified !== clip.modified
    )
      throw new Error("Changed");
    return { file, handle };
  }
  async function receive(clip: Clip) {
    if (
      busyJob(state.incoming) ||
      validating ||
      clip.start >= clip.end ||
      clip.end - clip.start > 3600
    )
      return report(clip, "declined");
    validating = clip.request;
    const operation = new AbortController();
    controller = operation;
    try {
      const { file } = await source(clip);
      if (operation.signal.aborted) return;
      patch({ incoming: { clip, name: file.name, phase: "review", percent: 0 } });
      report(clip, "review");
    } catch {
      report(clip, "failed");
    } finally {
      validating = undefined;
    }
  }
  async function approve(pick: (name: string) => Promise<FileSystemFileHandle>) {
    const job = state.incoming;
    const signal = controller?.signal;
    if (!job || job.phase !== "review" || !signal) return;
    update(job, "rendering");
    try {
      const target = await pick(job.name + ".cut.webm");
      signal.throwIfAborted();
      const { file, handle } = await source(job.clip);
      if (await handle.isSameEntry(target)) throw new Error("Source selected");
      const { renderClip } = await import("./renderClip");
      await renderClip(file, target, job.clip, signal, (percent) => {
        if (!signal.aborted && percent > (state.incoming?.percent ?? 0))
          update(job, "rendering", percent);
      });
      if (!signal.aborted) update(job, "done", 100);
    } catch {
      if (!signal.aborted) update(job, "failed");
    }
  }
  return {
    snapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    approve,
    decline,
    cancel,
    request(name: string, options: Omit<Clip, "kind" | "request">) {
      if (busyJob(state.outgoing)) return;
      const clip: Clip = { ...options, kind: "render", request: SecureRandom.uuidV4Unsafe() };
      send(clip);
      patch({ outgoing: { clip, name, phase: "review", percent: 0 } });
    },
    handle(message: Clip | Status | Extract<ProjectPacket, { kind: "cancelRender" }>) {
      if (message.kind === "render") void receive(message);
      else if (message.kind === "cancelRender") {
        if (state.incoming?.clip.request === message.request || validating === message.request)
          decline();
      } else if (state.outgoing?.clip.request === message.request) {
        patch({ outgoing: { ...state.outgoing, phase: message.phase, percent: message.percent } });
      }
    },
    reset() {
      decline();
      patch({ incoming: undefined });
    },
  };
}
