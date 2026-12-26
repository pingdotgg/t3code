import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { vi } from "vite-plus/test";
import { ConnectionTransientError } from "../connection/model.ts";
import { translatableError } from "../errors/translatable.ts";

import {
  attachmentUploadError,
  createAttachmentUploadRegistry,
  type AttachmentUploadError,
  type AttachmentUploadStatus,
} from "./attachmentUploads.ts";

interface UploadRequest {
  readonly environmentId: EnvironmentId;
  readonly attachment: { readonly id: string; readonly fileUri: string };
}

const environmentId = EnvironmentId.make("environment-1");
const uploadKey = (environment: EnvironmentId, id: string) => `${environment}:${id}`;

function request(id: string, environment = environmentId): UploadRequest {
  return { environmentId: environment, attachment: { id, fileUri: `file:///documents/${id}.pdf` } };
}

/** The registry over a promise-based transfer, as each client wires its own. */
function createQueue(options: {
  readonly upload: (
    request: UploadRequest,
    signal: AbortSignal,
    onProgress: (progress: number) => void,
  ) => Promise<string>;
  readonly onUploaded?: (
    request: UploadRequest,
    uploadedId: string,
  ) => Effect.Effect<void, AttachmentUploadError>;
  readonly onChange: (statuses: Readonly<Record<string, AttachmentUploadStatus>>) => void;
  readonly concurrencyPerEnvironment?: number;
  readonly address?: () => string;
}) {
  return createAttachmentUploadRegistry<UploadRequest>({
    key: (candidate) => uploadKey(candidate.environmentId, candidate.attachment.id),
    environmentId: (candidate) => candidate.environmentId,
    concurrencyPerEnvironment: options.concurrencyPerEnvironment ?? 3,
    upload: (candidate, report) =>
      Effect.tryPromise({
        try: (signal) => options.upload(candidate, signal, report),
        catch: attachmentUploadError,
      }),
    ...(options.onUploaded ? { onUploaded: options.onUploaded } : {}),
    ...(options.address ? { address: options.address } : {}),
    onChange: options.onChange,
  });
}

describe("attachment upload registry", () => {
  it("bounds concurrency, deduplicates updates, and drains all attachments", async () => {
    const gates = new Map<string, ReturnType<typeof Promise.withResolvers<string>>>();
    const fourthStarted = Promise.withResolvers<void>();
    const firstThreeStarted = Promise.withResolvers<void>();
    let active = 0;
    let maximum = 0;
    const upload = vi.fn(async (input: UploadRequest) => {
      active += 1;
      maximum = Math.max(maximum, active);
      const gate = Promise.withResolvers<string>();
      gates.set(input.attachment.id, gate);
      if (gates.size === 3) firstThreeStarted.resolve();
      if (gates.size === 4) fourthStarted.resolve();
      try {
        return await gate.promise;
      } finally {
        active -= 1;
      }
    });
    const queue = createQueue({ upload, onChange: () => {} });
    const requests = [request("one"), request("two"), request("three"), request("four")];
    queue.sync(requests);
    queue.sync(requests);
    await firstThreeStarted.promise;
    expect(upload).toHaveBeenCalledTimes(3);
    gates.get("one")!.resolve("uploaded");
    await fourthStarted.promise;
    for (const gate of gates.values()) gate.resolve("uploaded");
    await queue.settled();
    queue.sync(requests);
    await queue.settled();
    expect(maximum).toBe(3);
    expect(upload).toHaveBeenCalledTimes(4);
    queue.dispose();
  });

  it("cancels on disconnect and resumes from the same local draft on reconnect", async () => {
    const started = Promise.withResolvers<void>();
    let states: Readonly<Record<string, AttachmentUploadStatus>> = {};
    let signal: AbortSignal | undefined;
    const upload = vi.fn(async (_request: UploadRequest, currentSignal: AbortSignal) => {
      signal = currentSignal;
      started.resolve();
      return new Promise<string>((resolve) =>
        currentSignal.addEventListener("abort", () => resolve("aborted"), { once: true }),
      );
    });
    const queue = createQueue({
      upload,
      onChange: (next) => {
        states = next;
      },
    });
    const local = request("offline-draft");
    queue.sync([local]);
    await started.promise;
    queue.sync([]);
    await queue.settled();
    expect(signal?.aborted).toBe(true);
    expect(states).toEqual({});
    upload.mockResolvedValueOnce("uploaded");
    queue.sync([local]);
    await queue.settled();
    expect(upload.mock.calls[1]?.[0]).toBe(local);
    expect(states[uploadKey(environmentId, local.attachment.id)]).toEqual({
      status: "ready",
    });
    expect(local.attachment).toMatchObject({ fileUri: "file:///documents/offline-draft.pdf" });
    queue.dispose();
  });

  it.effect("keeps a running upload through a lost connection and starts the others after it", () =>
    Effect.gen(function* () {
      const runs: Array<PromiseWithResolvers<string> & { readonly id: string }> = [];
      const aborted: string[] = [];
      let address = "http://lan";
      const queue = createQueue({
        upload: ({ attachment: { id } }, signal) => {
          const run = { ...Promise.withResolvers<string>(), id };
          signal.addEventListener("abort", () => aborted.push(id));
          runs.push(run);
          return run.promise;
        },
        onChange: () => {},
        concurrencyPerEnvironment: 2,
        address: () => address,
      });
      const ids = ["running", "broken", "waiting"];
      const requests = ids.map((id) => request(id));
      const statuses = () => ids.map((id) => queue.status(uploadKey(environmentId, id))?.status);
      const disconnected = new Set([environmentId]);
      queue.sync(requests);
      queue.sync(requests, disconnected);
      runs[1]!.reject(new ConnectionTransientError({ reason: "transport", detail: "Lost" }));
      runs[0]!.resolve("uploaded");
      yield* Effect.promise(() => queue.settled());
      expect(aborted).toEqual([]);
      expect(runs).toHaveLength(2);
      expect(statuses()).toEqual(["ready", undefined, undefined]);

      queue.sync(requests);
      expect(runs.slice(2).map((run) => run.id)).toEqual(["broken", "waiting"]);
      queue.sync(requests, disconnected);
      const refused = queue.current(uploadKey(environmentId, "waiting"))!;
      runs[3]!.reject(new Error("Upload rejected (413)"));
      yield* Fiber.await(refused);
      // The other transfer still sends to the address that is gone. A waiting send gets the new one.
      address = "http://relay";
      const send = yield* Effect.forkChild(queue.upload(requests[1]!), { startImmediately: true });
      queue.sync(requests);
      yield* Effect.yieldNow;
      expect(runs.slice(4).map((run) => run.id)).toEqual(["broken"]);
      // The new transfer has lost nothing, so a live move does not cut it off.
      address = "http://lan";
      queue.sync(requests);
      yield* Effect.yieldNow;
      expect(aborted).toEqual(["broken"]);
      runs[4]!.resolve("uploaded");
      expect(yield* Fiber.join(send)).toBe("uploaded");
      yield* Effect.promise(() => queue.settled());
      expect(aborted).toEqual(["broken"]);
      expect(statuses()).toEqual(["ready", "ready", "failed"]);
      queue.dispose();
    }),
  );

  it.effect("starts a stalled upload over after a live session moves to another address", () =>
    Effect.gen(function* () {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const pass = (ms: number) => Effect.promise(() => vi.advanceTimersByTimeAsync(ms));
      const runs: Array<PromiseWithResolvers<string> & { report: (progress: number) => void }> = [];
      let address = "http://relay";
      const queue = createQueue({
        upload: (_request, _signal, report) => {
          const run = { ...Promise.withResolvers<string>(), report };
          runs.push(run);
          return run.promise;
        },
        onChange: () => {},
        address: () => address,
      });
      const local = request("video");
      queue.sync([local]);
      const send = yield* Effect.forkChild(queue.upload(local), { startImmediately: true });
      // A drop that came back at the same address does not count against the later live move.
      queue.sync([local], new Set([environmentId]));
      queue.sync([local]);
      address = "http://lan";
      queue.sync([local]);
      // The old route still carries the bytes, so the transfer goes on.
      yield* pass(9_000);
      runs[0]!.report(0.5);
      // A drop does not cut it off either, and there is nothing to start over on until it ends.
      queue.sync([local], new Set([environmentId]));
      yield* pass(20_000);
      expect(runs).toHaveLength(1);
      queue.sync([local]);
      yield* pass(10_000);
      expect(runs).toHaveLength(2);
      // The old route can also fail the transfer before it counts as stalled.
      address = "http://relay";
      queue.sync([local]);
      runs[1]!.reject(new ConnectionTransientError({ reason: "transport", detail: "Lost" }));
      yield* pass(0);
      expect(runs).toHaveLength(3);
      runs[2]!.resolve("uploaded");
      expect(yield* Fiber.join(send)).toBe("uploaded");
      queue.dispose();
    }).pipe(Effect.ensuring(Effect.sync(() => vi.useRealTimers()))),
  );

  it("retries a failed attachment when the worker restores requests after reconnect", async () => {
    let states: Readonly<Record<string, AttachmentUploadStatus>> = {};
    const upload = vi
      .fn()
      .mockRejectedValueOnce(new Error("Disconnected"))
      .mockResolvedValue("uploaded");
    const queue = createQueue({
      upload,
      onChange: (next) => {
        states = next;
      },
    });
    const local = request("failed-upload");
    const key = uploadKey(environmentId, local.attachment.id);
    queue.sync([local]);
    await queue.settled();
    expect(states[key]?.status).toBe("failed");
    queue.sync([local]);
    await queue.settled();
    expect(upload).toHaveBeenCalledTimes(1);
    queue.sync([]);
    queue.sync([local]);
    await queue.settled();
    expect(upload).toHaveBeenCalledTimes(2);
    expect(states[key]?.status).toBe("ready");
    queue.dispose();
  });

  it("keeps failures stable until retry and reports bounded progress", async () => {
    let states: Readonly<Record<string, AttachmentUploadStatus>> = {};
    const progress: number[] = [];
    const upload = vi.fn(
      async (
        _request: UploadRequest,
        _signal: AbortSignal,
        report: (value: number) => void,
      ): Promise<string> => {
        report(0.12);
        report(0.13);
        report(1.1);
        throw translatableError("Server unavailable");
      },
    );
    const queue = createQueue({
      upload,
      onChange: (next) => {
        states = next;
        const state = next[uploadKey(environmentId, "file")];
        if (state?.status === "uploading") progress.push(state.progress);
      },
    });
    queue.sync([request("file")]);
    await queue.settled();
    queue.sync([request("file")]);
    expect(upload).toHaveBeenCalledOnce();
    expect(states[uploadKey(environmentId, "file")]).toEqual({
      status: "failed",
      reason: "Server unavailable",
      i18nMessage: ["Server unavailable"],
    });
    expect(progress).toEqual([0, 0.1, 1]);
    upload.mockImplementationOnce(async (_request, _signal, report) => {
      report(0.5);
      return "uploaded";
    });
    queue.retry(uploadKey(environmentId, "file"));
    expect(states[uploadKey(environmentId, "file")]).toEqual({
      status: "uploading",
      progress: 0.5,
      retrying: true,
    });
    await queue.settled();
    expect(states[uploadKey(environmentId, "file")]).toEqual({ status: "ready" });
    queue.dispose();
  });

  it.effect("joins a send to the running upload instead of uploading again", () =>
    Effect.gen(function* () {
      const gate = Promise.withResolvers<string>();
      const started = Promise.withResolvers<void>();
      const uploaded = vi.fn();
      const upload = vi.fn(async () => {
        started.resolve();
        return gate.promise;
      });
      let states: Readonly<Record<string, AttachmentUploadStatus>> = {};
      const queue = createQueue({
        upload,
        onUploaded: uploaded,
        onChange: (next) => {
          states = next;
        },
      });
      const local = request("video");
      queue.sync([local]);
      yield* Effect.promise(() => started.promise);
      // Sending hands the attachment from the draft to the outbox, which uploads it too.
      const sent = yield* Effect.forkChild(queue.upload(local), { startImmediately: true });
      queue.sync([]);
      gate.resolve("uploaded-1");
      expect(yield* Fiber.join(sent)).toBe("uploaded-1");
      expect(upload).toHaveBeenCalledOnce();
      expect(uploaded).toHaveBeenCalledExactlyOnceWith(local, "uploaded-1");
      yield* Effect.promise(() => queue.settled());
      expect(states).toEqual({});
      queue.dispose();
    }),
  );
});
