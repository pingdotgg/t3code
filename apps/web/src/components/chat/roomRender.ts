import { readCut, type prepareVideo, type VideoSource } from "./agentVideo";
import type { ProjectPacket } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type { RangeRequest } from "./videoRange";

export type Clip = Extract<ProjectPacket, { kind: "render" }>;
type Status = Extract<ProjectPacket, { kind: "renderStatus" }>;
type Job = {
  clip: Clip;
  name: string;
  phase: Status["phase"];
  percent: number;
  delegate?: boolean;
  delegated?: boolean;
};
type Save = (name: string) => Promise<FileSystemFileHandle>;
let activeExports = 0;
async function canRender(clip: Clip) {
  try {
    const result = await VideoEncoder.isConfigSupported({
      codec: "vp09.00.31.08",
      width: clip.format === "16:9" ? 1280 : 720,
      height: clip.format === "9:16" ? 1280 : 720,
      bitrate: 3500000,
      framerate: 30,
    });
    return result.supported === true;
  } catch {
    return false;
  }
}
type State = { agent?: string | undefined; incoming?: Job | undefined; outgoing?: Job | undefined };
export function busyJob(job: Job | undefined) {
  return job?.phase === "rendering" || job?.phase === "review";
}
export function createRoomRender(
  send: (packet: ProjectPacket) => void,
  resolve: (id: string) => Promise<FileSystemFileHandle>,
  read: RangeRequest,
) {
  let state: State = {};
  const received = new Set<string>();
  let local: AbortController | undefined;
  let controller: AbortController | undefined;
  let validating: string | undefined;
  const listeners = new Set<() => void>();
  type Task = Awaited<ReturnType<typeof prepareVideo>>;
  let waiting: Task | undefined;
  let timer: number | undefined;
  let submitted: Task | undefined;
  function finish(task: Task, phase: string) {
    void task.workspace
      .finish(task.result, JSON.stringify({ phase }))
      .catch(() => patch({ agent: "failed" }));
  }
  function stopAgent(phase = "canceled") {
    window.clearTimeout(timer);
    if (waiting) finish(waiting, phase);
    waiting = undefined;
    patch({ agent: undefined });
  }
  function watch(task: Task, video: VideoSource) {
    stopAgent();
    waiting = task;
    patch({ agent: "waiting" });
    const deadline = Date.now() + 600000;
    async function poll() {
      if (waiting !== task) return;
      if (Date.now() > deadline) {
        stopAgent("expired");
        return;
      }
      if (busyJob(state.outgoing)) {
        timer = window.setTimeout(() => void poll(), 2000);
        return;
      }
      try {
        const text = await task.workspace.read(task.path);
        if (waiting !== task) return;
        if (Date.now() > deadline) {
          stopAgent("expired");
          return;
        }
        const cut = readCut(text, task.duration);
        if (cut && !busyJob(state.outgoing)) {
          request(video.item.name, {
            ...cut,
            id: video.item.id,
            size: video.size,
            modified: video.modified,
          });
          submitted = task;
          waiting = undefined;
          patch({ agent: undefined });
          return;
        }
        if (text && !cut) patch({ agent: "invalid" });
        timer = window.setTimeout(() => void poll(), 2000);
      } catch {
        if (waiting === task) {
          stopAgent("failed");
          patch({ agent: "failed" });
        }
      }
    }
    void poll();
  }
  function request(name: string, options: Omit<Clip, "kind" | "request">) {
    if (busyJob(state.outgoing)) return;
    const clip: Clip = { ...options, kind: "render", request: SecureRandom.uuidV4Unsafe() };
    patch({ outgoing: { clip, name, phase: "review", percent: 0 } });
    void canRender(clip).then((editorAvailable) => {
      if (state.outgoing?.clip !== clip || !busyJob(state.outgoing)) return;
      try {
        send({ ...clip, editorAvailable: editorAvailable && !activeExports });
      } catch {
        outgoing("failed");
      }
    });
  }
  function patch(change: State) {
    state = { ...state, ...change };
    for (const listener of listeners) listener();
  }
  function report(clip: Clip, phase: Status["phase"], percent = 0) {
    try {
      send({
        kind: "renderStatus",
        request: clip.request,
        phase,
        percent,
        ...(state.incoming?.clip === clip && state.incoming.delegated && { delegated: true }),
      });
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
    local?.abort();
    local = undefined;
    stopAgent();
    if (submitted) {
      finish(submitted, "canceled");
      submitted = undefined;
    }
    patch({ outgoing: undefined });
    if (job && busyJob(job)) {
      try {
        send({ kind: "cancelRender", request: job.clip.request });
      } catch {
        /* The transport may already be closed. */
      }
    }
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
    if (received.has(clip.request)) return;
    if (received.size >= 2048) return report(clip, "declined");
    received.add(clip.request);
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
      const delegate =
        clip.editorAvailable === true &&
        (!(await canRender(clip)) || (activeExports > 0 && file.size <= 128 * 1024 * 1024));
      if (operation.signal.aborted) return;
      patch({ incoming: { clip, name: file.name, phase: "review", percent: 0, delegate } });
      report(clip, "review");
    } catch {
      report(clip, "failed");
    } finally {
      validating = undefined;
    }
  }
  async function approve(pick: Save) {
    const job = state.incoming;
    const signal = controller?.signal;
    if (!job || job.phase !== "review" || !signal || job.delegated) return;
    if (job.delegate) {
      const delegated = { ...job, delegated: true };
      patch({ incoming: delegated });
      try {
        send({
          kind: "renderStatus",
          request: job.clip.request,
          phase: "review",
          percent: 0,
          delegated: true,
        });
      } catch {
        update(delegated, "failed");
      }
      return;
    }
    update(job, "rendering");
    activeExports++;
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
    } finally {
      activeExports--;
    }
  }
  function outgoing(phase: Status["phase"], percent = 0, delegated = false) {
    const job = state.outgoing;
    if (!job || !busyJob(job)) return;
    if (phase !== "review" && phase !== "rendering") {
      local?.abort();
      local = undefined;
      if (submitted) {
        finish(submitted, phase);
        submitted = undefined;
      }
    }
    patch({ outgoing: { ...job, phase, percent, delegated } });
  }
  async function approveLocal(pick: Save) {
    const job = state.outgoing;
    if (!job?.delegated || job.phase !== "review" || local) return;
    local = new AbortController();
    const { signal } = local;
    function progress(phase: Status["phase"], percent: number) {
      if (signal.aborted || state.outgoing?.clip !== job?.clip || !job) return;
      outgoing(phase, percent, true);
      try {
        send({ kind: "editorProgress", request: job.clip.request, phase, percent });
      } catch {
        outgoing("failed", 0, true);
      }
    }
    activeExports++;
    try {
      progress("rendering", 0);
      signal.throwIfAborted();
      const target = await pick(job.name + ".cut.webm");
      signal.throwIfAborted();
      const { renderClip } = await import("./renderClip");
      await renderClip(read, target, job.clip, signal, (percent) => {
        if (percent > (state.outgoing?.percent ?? 0)) progress("rendering", percent);
      });
      progress("done", 100);
    } catch {
      progress("failed", 0);
    } finally {
      activeExports--;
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
    approveLocal,
    delegate(enabled: boolean) {
      const job = state.incoming;
      if (job?.phase === "review" && job.clip.editorAvailable && !job.delegated)
        patch({ incoming: { ...job, delegate: enabled } });
    },
    decline,
    cancel,
    request,
    watch,
    stopAgent,
    handle(
      message: Clip | Status | Extract<ProjectPacket, { kind: "cancelRender" | "editorProgress" }>,
    ) {
      if (message.kind === "render") void receive(message);
      else if (message.kind === "cancelRender") {
        if (state.incoming?.clip.request === message.request || validating === message.request)
          decline();
      } else if (message.kind === "editorProgress") {
        const job = state.incoming;
        if (
          job?.delegated &&
          busyJob(job) &&
          job.clip.request === message.request &&
          message.phase !== "review"
        )
          patch({ incoming: { ...job, phase: message.phase, percent: message.percent } });
      } else if (state.outgoing?.clip.request === message.request) {
        if (state.outgoing.delegated && message.phase !== "declined" && message.phase !== "failed")
          return;
        if (state.outgoing.phase === "rendering" && message.phase === "review") return;
        outgoing(message.phase, message.percent, message.delegated);
      }
    },
    reset() {
      decline();
      patch({ incoming: undefined });
    },
  };
}
