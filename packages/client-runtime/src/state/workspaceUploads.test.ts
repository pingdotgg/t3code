import { BearerConnectionTarget, RelayConnectionTarget } from "../connection/model.ts";
import {
  EnvironmentId,
  PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  type ProjectCreateUploadUrlInput,
  type ProjectCreateUploadUrlResult,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  createEnvironmentPermitPool,
  createWorkspaceUploadController,
  prepareWorkspaceUploadCandidates,
  validateUploadTargetDirectory,
  workspaceUploadMaxBytes,
} from "./workspaceUploads.ts";

const ENV_ID = EnvironmentId.make("env-upload-test");
const FIXED_EXPIRES_AT = 1_800_000_000_000;

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("workspaceUploads", () => {
  it("applies 50 MB limit on relay routes and 2 GB limit on direct or Tailscale routes", () => {
    const relayConnection = {
      target: new RelayConnectionTarget({ environmentId: ENV_ID, label: "Relay" }),
      httpBaseUrl: "https://relay.example.com/env/",
    };
    const directLoopback = {
      target: new BearerConnectionTarget({
        environmentId: ENV_ID,
        label: "Local",
        connectionId: "lan-1",
      }),
      httpBaseUrl: "http://127.0.0.1:3773/",
    };
    const tailscalePeer = {
      target: new BearerConnectionTarget({
        environmentId: ENV_ID,
        label: "Tailnet",
        connectionId: "ts-1",
      }),
      httpBaseUrl: "http://workstation:3773/",
    };

    expect(workspaceUploadMaxBytes(relayConnection, true)).toBe(PROVIDER_SEND_TURN_MAX_FILE_BYTES);
    expect(workspaceUploadMaxBytes(directLoopback)).toBe(PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES);
    expect(workspaceUploadMaxBytes(tailscalePeer, true)).toBe(
      PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
    );
  });

  it("filters .git paths automatically and rejects files over the connection limit", () => {
    const prepared = prepareWorkspaceUploadCandidates({
      targetDirectory: "packages/app",
      maxUploadBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES,
      extraSkippedGitCount: 1,
      candidates: [
        { relativePath: "repo/.git/config", sizeBytes: 120, source: "git-config" },
        { relativePath: "repo/GIT~1/HEAD", sizeBytes: 32, source: "git-short" },
        { relativePath: "repo/.git. /index", sizeBytes: 64, source: "git-dot" },
        { relativePath: "repo/src/index.ts", sizeBytes: 256, source: "index" },
        {
          relativePath: "repo/huge.bin",
          sizeBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1,
          source: "huge",
        },
      ],
    });

    expect(prepared.skippedGitCount).toBe(4);
    expect(prepared.accepted.map((entry) => entry.relativePath)).toEqual([
      "packages/app/repo/src/index.ts",
    ]);
    expect(prepared.rejectedErrors).toHaveLength(1);
    expect(prepared.rejectedErrors[0]?.reason).toContain("50 MB");
  });

  it("validates workspace-relative target directories and rejects traversal, absolute paths, and .git segments", () => {
    expect(validateUploadTargetDirectory("")).toEqual({ ok: true, normalized: "" });
    expect(validateUploadTargetDirectory(" . ")).toEqual({ ok: true, normalized: "" });
    expect(validateUploadTargetDirectory("./public\\uploads/2027/")).toEqual({
      ok: true,
      normalized: "public/uploads/2027",
    });

    expect(validateUploadTargetDirectory("../escape")).toMatchObject({
      ok: false,
      code: "traversal",
    });
    expect(validateUploadTargetDirectory("src/../../escape")).toMatchObject({
      ok: false,
      code: "traversal",
    });
    expect(validateUploadTargetDirectory("/etc/passwd")).toMatchObject({
      ok: false,
      code: "absolute",
    });
    expect(validateUploadTargetDirectory("C:\\Windows\\Temp")).toMatchObject({
      ok: false,
      code: "absolute",
    });
    expect(validateUploadTargetDirectory("~/Desktop")).toMatchObject({
      ok: false,
      code: "absolute",
    });
    expect(validateUploadTargetDirectory("repo/.git/hooks")).toMatchObject({
      ok: false,
      code: "git",
    });

    const rejected = prepareWorkspaceUploadCandidates({
      targetDirectory: "../outside",
      maxUploadBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES,
      candidates: [{ relativePath: "a.txt", sizeBytes: 5, source: "a" }],
    });
    expect(rejected.accepted).toEqual([]);
    expect(rejected.rejectedErrors).toHaveLength(1);
    expect(rejected.rejectedErrors[0]?.reason).toContain("escape");
  });

  it("bounds concurrency to 3 per environment and tracks byte progress", async () => {
    let activeTransfers = 0;
    let peakTransfers = 0;
    const gates = Array.from({ length: 5 }, () => deferred<void>());
    const started = deferred<void>();
    let startedCount = 0;

    const controller = createWorkspaceUploadController<number>({
      environmentId: ENV_ID,
      cwd: "/workspace",
      permitPool: createEnvironmentPermitPool(3),
      createUploadUrl: async (input) => ({
        status: "ready",
        relativePath: input.relativePath,
        relativeUrl: `/api/projects/upload/${encodeURIComponent(input.relativePath)}`,
        expiresAt: FIXED_EXPIRES_AT,
        replacedExisting: false,
      }),
      resolveUploadUrl: (relativeUrl) => `http://127.0.0.1:3773${relativeUrl}`,
      transport: async ({ source, sizeBytes, onProgress }) => {
        activeTransfers += 1;
        peakTransfers = Math.max(peakTransfers, activeTransfers);
        startedCount += 1;
        onProgress(sizeBytes / 2);
        if (startedCount === 3) started.resolve();
        await gates[source]!.promise;
        activeTransfers -= 1;
      },
    });

    controller.enqueue(
      prepareWorkspaceUploadCandidates({
        targetDirectory: "",
        maxUploadBytes: PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
        candidates: [0, 1, 2, 3, 4].map((index) => ({
          relativePath: `file-${index}.bin`,
          sizeBytes: 100,
          source: index,
        })),
      }),
    );

    await started.promise;
    expect(peakTransfers).toBe(3);
    expect(controller.getSnapshot()?.uploadedBytes).toBe(150);

    for (const gate of gates) gate.resolve();
    await new Promise<void>((resolve) => {
      const unsubscribe = controller.subscribe(() => {
        if (controller.getSnapshot()?.status === "completed") {
          unsubscribe();
          resolve();
        }
      });
      if (controller.getSnapshot()?.status === "completed") {
        unsubscribe();
        resolve();
      }
    });

    expect(peakTransfers).toBe(3);
    expect(controller.getSnapshot()?.completedFiles).toBe(5);
    expect(controller.getSnapshot()?.uploadedBytes).toBe(500);
  });

  it("serializes conflict prompts and applies Apply-to-all across remaining files", async () => {
    const mintedModes: Array<{ path: string; mode: ProjectCreateUploadUrlInput["conflictMode"] }> =
      [];
    const settledSummaries: Array<{ overwrittenPaths: ReadonlyArray<string> }> = [];
    const firstConflictShown = deferred<void>();

    const controller = createWorkspaceUploadController<string>({
      environmentId: ENV_ID,
      cwd: "/workspace",
      permitPool: createEnvironmentPermitPool(3),
      createUploadUrl: async (input): Promise<ProjectCreateUploadUrlResult> => {
        mintedModes.push({ path: input.relativePath, mode: input.conflictMode });
        if (input.conflictMode === "fail") {
          return { status: "conflict", relativePath: input.relativePath };
        }
        return {
          status: "ready",
          relativePath:
            input.conflictMode === "rename"
              ? input.relativePath.replace(".txt", " (1).txt")
              : input.relativePath,
          relativeUrl: "/api/projects/upload/token.sig",
          expiresAt: FIXED_EXPIRES_AT,
          replacedExisting: input.conflictMode === "overwrite",
        };
      },
      resolveUploadUrl: (url) => `http://127.0.0.1:3773${url}`,
      transport: async () => {},
      onBatchSettled: (summary) => {
        settledSummaries.push({ overwrittenPaths: summary.overwrittenPaths });
      },
    });

    const completed = deferred<void>();
    controller.subscribe(() => {
      const snap = controller.getSnapshot();
      if (snap?.pendingConflict) firstConflictShown.resolve();
      if (snap?.status === "completed") completed.resolve();
    });

    controller.enqueue(
      prepareWorkspaceUploadCandidates({
        targetDirectory: "docs",
        maxUploadBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES,
        candidates: [
          { relativePath: "a.txt", sizeBytes: 10, source: "a" },
          { relativePath: "b.txt", sizeBytes: 10, source: "b" },
        ],
      }),
    );

    await firstConflictShown.promise;
    expect(controller.getSnapshot()?.pendingConflict?.canApplyToAll).toBe(true);
    controller.resolveConflict({ choice: "overwrite", applyToAll: true });

    await completed.promise;
    expect(controller.getSnapshot()?.completedFiles).toBe(2);
    expect(settledSummaries[0]?.overwrittenPaths.toSorted()).toEqual(["docs/a.txt", "docs/b.txt"]);
  });

  it("supports mid-flight cancel preserving completed files and retry for failed items", async () => {
    const secondStarted = deferred<void>();
    let abortedSecond = false;

    const controller = createWorkspaceUploadController<string>({
      environmentId: ENV_ID,
      cwd: "/workspace",
      permitPool: createEnvironmentPermitPool(1),
      createUploadUrl: async (input) => ({
        status: "ready",
        relativePath: input.relativePath,
        relativeUrl: "/api/projects/upload/token.sig",
        expiresAt: FIXED_EXPIRES_AT,
        replacedExisting: false,
      }),
      resolveUploadUrl: (url) => `http://127.0.0.1:3773${url}`,
      transport: async ({ source, signal }) => {
        if (source === "first") return;
        secondStarted.resolve();
        await new Promise<void>((_, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              abortedSecond = true;
              reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true },
          );
        });
      },
    });

    controller.enqueue(
      prepareWorkspaceUploadCandidates({
        targetDirectory: "",
        maxUploadBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES,
        candidates: [
          { relativePath: "done.txt", sizeBytes: 5, source: "first" },
          { relativePath: "in-flight.txt", sizeBytes: 5, source: "second" },
        ],
      }),
    );

    await secondStarted.promise;
    controller.cancel();
    expect(abortedSecond).toBe(true);
    expect(controller.getSnapshot()?.status).toBe("cancelled");
    expect(controller.getSnapshot()?.completedFiles).toBe(1);

    // Now enqueue a failing item and retry it
    let failAttempt = 0;
    const retryController = createWorkspaceUploadController<string>({
      environmentId: ENV_ID,
      cwd: "/workspace",
      createUploadUrl: async (input) => ({
        status: "ready",
        relativePath: input.relativePath,
        relativeUrl: "/api/projects/upload/token.sig",
        expiresAt: FIXED_EXPIRES_AT,
        replacedExisting: false,
      }),
      resolveUploadUrl: (url) => `http://127.0.0.1:3773${url}`,
      transport: async () => {
        failAttempt += 1;
        if (failAttempt === 1) throw new Error("Temporary network error");
      },
    });

    const firstFailed = deferred<void>();
    const retrySucceeded = deferred<void>();
    retryController.subscribe(() => {
      const snap = retryController.getSnapshot();
      if (snap?.status === "failed") firstFailed.resolve();
      if (snap?.status === "completed") retrySucceeded.resolve();
    });

    retryController.enqueue(
      prepareWorkspaceUploadCandidates({
        targetDirectory: "",
        maxUploadBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES,
        candidates: [{ relativePath: "flaky.txt", sizeBytes: 12, source: "flaky" }],
      }),
    );

    await firstFailed.promise;
    expect(retryController.getSnapshot()?.failedFiles).toBe(1);

    retryController.retryFailed();
    await retrySucceeded.promise;
    expect(retryController.getSnapshot()?.completedFiles).toBe(1);
    expect(retryController.getSnapshot()?.failedFiles).toBe(0);
  });

  it("aborts overlapping enqueue batches together, releases sources once, and rejects enqueues after dispose", async () => {
    const firstInFlight = deferred<void>();
    const abortedSources: Array<string> = [];
    const releasedSources: Array<string> = [];

    const fastSettled = deferred<void>();
    const controller = createWorkspaceUploadController<string>({
      environmentId: ENV_ID,
      cwd: "/workspace",
      permitPool: createEnvironmentPermitPool(3),
      createUploadUrl: async (input) => ({
        status: "ready",
        relativePath: input.relativePath,
        relativeUrl: "/api/projects/upload/token.sig",
        expiresAt: FIXED_EXPIRES_AT,
        replacedExisting: false,
      }),
      resolveUploadUrl: (url) => `http://127.0.0.1:3773${url}`,
      onReleaseSources: (sources) => {
        releasedSources.push(...sources);
        if (releasedSources.includes("fast")) fastSettled.resolve();
      },
      transport: async ({ source, signal }) => {
        if (source === "fast") return;
        firstInFlight.resolve();
        await new Promise<void>((_, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              abortedSources.push(source);
              reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true },
          );
        });
      },
    });

    controller.enqueue(
      prepareWorkspaceUploadCandidates({
        targetDirectory: "",
        maxUploadBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES,
        candidates: [{ relativePath: "slow.bin", sizeBytes: 100, source: "slow" }],
      }),
    );
    await firstInFlight.promise;

    controller.enqueue(
      prepareWorkspaceUploadCandidates({
        targetDirectory: "",
        maxUploadBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES,
        candidates: [{ relativePath: "fast.txt", sizeBytes: 10, source: "fast" }],
      }),
    );
    await fastSettled.promise;

    controller.cancel();
    await Promise.resolve();
    expect(abortedSources).toEqual(["slow"]);
    expect(releasedSources.toSorted()).toEqual(["fast", "slow"]);

    controller.dispose();
    controller.enqueue(
      prepareWorkspaceUploadCandidates({
        targetDirectory: "",
        maxUploadBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES,
        candidates: [{ relativePath: "late.txt", sizeBytes: 10, source: "late" }],
      }),
    );
    expect(controller.getSnapshot()).toBeNull();
    expect(releasedSources).toContain("late");
  });
});
