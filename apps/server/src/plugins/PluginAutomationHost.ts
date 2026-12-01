// @effect-diagnostics-next-line nodeBuiltinImport:off -- The worker loader needs flags that reject symlinks and FIFOs.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The worker loader reads a bounded installed source file.
import * as NodeFSP from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- This path names the installed worker file.
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";
import type { MilestoneEvent, PluginManifest, PluginInstallation } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import type * as MilestoneHub from "../milestones/MilestoneHub.ts";
import { automationDirectory, MAX_AUTOMATION_BYTES } from "./automationStorage.ts";
import { readEntry } from "./bundledAutomationEntries.ts";

function automationEntries(manifests: ReadonlyArray<PluginInstallation>) {
  return manifests.flatMap(({ manifest, source, enabled }) =>
    enabled
      ? (manifest.contributes?.automation ?? []).map((entry) => ({
          ...entry,
          manifest,
          source,
        }))
      : [],
  );
}

type Entry = ReturnType<typeof automationEntries>[number];
const entryKey = ({ manifest, id, entrypoint }: Entry) => `${manifest.id}/${id}/${entrypoint}`;
const keyOf = (entry: Entry) => `${entry.source}/${entryKey(entry)}`;

async function readLocalEntry(stateDir: string, id: string, entrypoint: string) {
  const file = await NodeFSP.open(
    NodePath.join(automationDirectory(stateDir, id), entrypoint),
    NodeFS.constants.O_RDONLY |
      (NodeFS.constants.O_NOFOLLOW ?? 0) |
      (NodeFS.constants.O_NONBLOCK ?? 0),
  );
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > MAX_AUTOMATION_BYTES) throw new Error("Invalid worker");
    const bytes = Buffer.alloc(MAX_AUTOMATION_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await file.read(bytes, size, bytes.length - size, size);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    if (size > MAX_AUTOMATION_BYTES) throw new Error("Invalid worker");
    return bytes.toString("utf8", 0, size);
  } finally {
    await file.close();
  }
}

export type AutomationEntryLoader = (entry: Entry, stateDir: string) => Promise<string>;
const loadWorker: AutomationEntryLoader = ({ source, manifest, entrypoint }, stateDir) =>
  source === "catalog"
    ? readEntry(manifest.id, entrypoint)
    : readLocalEntry(stateDir, manifest.id, entrypoint);

const MAX_WORKERS = 8;
const MAX_PENDING = 32;

function publicMilestone(event: MilestoneEvent) {
  if (event.isSubagentChild) return;
  switch (event.type) {
    case "thread.run_settled":
      return { type: event.type, threadId: event.threadId, outcome: event.outcome };
    case "thread.needs_input":
      return { type: event.type, threadId: event.threadId, kind: event.kind };
    case "thread.input_resolved":
      return { type: event.type, threadId: event.threadId };
  }
}

const runEntry = Effect.fn("PluginAutomationHost.runEntry")(
  function* (
    entry: Entry,
    hub: Pick<MilestoneHub.MilestoneHub["Service"], "subscribe">,
    stateDir: string,
    loadEntry: AutomationEntryLoader,
  ) {
    const source = yield* Effect.tryPromise({
      try: () => loadEntry(entry, stateDir),
      catch: () => "load",
    });
    const stream = yield* hub.subscribe();
    const worker = yield* Effect.acquireRelease(
      Effect.try({
        try: () => {
          const worker = new NodeWorkerThreads.Worker(
            new URL(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`),
            {
              env: {},
              execArgv: [],
              stdout: true,
              stderr: true,
              resourceLimits: { maxOldGenerationSizeMb: 48 },
              workerData: { stateDir },
            },
          );
          worker.stdout.resume();
          worker.stderr.resume();
          return worker;
        },
        catch: () => "spawn",
      }),
      (worker) => Effect.promise(() => worker.terminate().catch(() => undefined)),
    );
    let pending = 0;
    let threadIds: Set<string> | undefined;
    yield* Effect.raceFirst(
      Effect.callback<void, string>((resume) => {
        worker.on("message", (message: unknown) => {
          if (message === "ack" && pending > 0) pending -= 1;
          if (message === "configuration-error") resume(Effect.fail("configuration error"));
          if (
            threadIds === undefined &&
            typeof message === "object" &&
            message !== null &&
            "subscribe" in message &&
            Array.isArray(message.subscribe) &&
            message.subscribe.length <= 128 &&
            message.subscribe.every((id) => typeof id === "string" && id.length <= 120)
          ) {
            threadIds = new Set(message.subscribe);
            worker.postMessage("subscribed", []);
          }
        });
        worker.once("error", () => resume(Effect.fail("worker error")));
        worker.once("exit", (code) =>
          resume(code === 0 ? Effect.void : Effect.fail("worker exit")),
        );
      }),
      stream.pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            const safe = publicMilestone(event);
            if (
              safe === undefined ||
              safe.threadId === null ||
              !threadIds?.has(safe.threadId) ||
              pending >= MAX_PENDING
            )
              return;
            pending += 1;
            worker.postMessage(safe, []);
          }),
        ),
      ),
    );
  },
  Effect.scoped,
  Effect.catch((reason) => Effect.logWarning(`Plugin automation ${reason}.`)),
);

export const supervise = Effect.fn("PluginAutomationHost.supervise")(function* (
  changes: Stream.Stream<ReadonlyArray<PluginInstallation>>,
  trusted: ReadonlyArray<PluginManifest>,
  hub: Pick<MilestoneHub.MilestoneHub["Service"], "subscribe">,
  stateDir: string,
  loadEntry = loadWorker,
) {
  const allowed = new Set(
    automationEntries(
      trusted.map((manifest) => ({
        source: "catalog",
        manifest,
        enabled: true,
      })),
    ).map(entryKey),
  );
  const running = new Map<string, { fiber: Fiber.Fiber<void>; manifest: PluginManifest }>();
  yield* changes.pipe(
    Stream.runForEach((installations) =>
      Effect.gen(function* () {
        const selected = new Map(
          automationEntries(installations)
            .filter((entry) => entry.source === "local" || allowed.has(entryKey(entry)))
            .slice(0, MAX_WORKERS)
            .map((entry) => [keyOf(entry), entry]),
        );
        for (const [key, { fiber, manifest }] of running) {
          if (selected.get(key)?.manifest === manifest) continue;
          yield* Fiber.interrupt(fiber);
          running.delete(key);
        }
        for (const [key, entry] of selected) {
          if (running.has(key)) continue;
          const fiber = yield* runEntry(entry, hub, stateDir, loadEntry).pipe(Effect.forkScoped);
          running.set(key, { fiber, manifest: entry.manifest });
        }
      }),
    ),
  );
}, Effect.scoped);
