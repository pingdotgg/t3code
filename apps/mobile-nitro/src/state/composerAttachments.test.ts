import type { AttachmentUploadCycleResult } from "@t3tools/client-runtime/state/attachments";
import { AuthOrchestrationOperateScope, EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const { registry, phaseAtom, configAtom, runAttachmentUploadCycle } = vi.hoisted(() => ({
  registry: { current: undefined as unknown },
  phaseAtom: { current: undefined as unknown },
  configAtom: { current: undefined as unknown },
  runAttachmentUploadCycle: vi.fn(),
}));

vi.mock("app-t3uikit", () => ({ T3UIKit: vi.fn() }));
vi.mock("../platform/native.ts", () => ({ randomUUID: () => "id", t3Platform: () => ({}) }));
vi.mock("../ui/uikit.ts", () => ({ showAlert: async () => {} }));
vi.mock("../i18n/messages.ts", () => ({ m: String }));
vi.mock("../connection/runtime.ts", () => ({ connectionAtomRuntime: {} }));
vi.mock("./assets.ts", () => ({ assetEnvironment: {} }));
vi.mock("./registry.ts", () => ({
  get appAtomRegistry() {
    return registry.current;
  },
}));
vi.mock("./environments.ts", () => ({
  environmentPresentations: { connectionPhaseAtom: () => phaseAtom.current },
}));
vi.mock("./server.ts", () => ({
  environmentSession: {
    sessionStateAtom: () => Atom.make({ scopes: [AuthOrchestrationOperateScope] }),
    preparedConnectionValueAtom: () => Atom.make(Option.some({ httpBaseUrl: "http://host" })),
  },
  readEnvironmentScope: () => true,
  serverEnvironment: { configValueAtom: () => configAtom.current },
  sessionHasScope: () => true,
}));
vi.mock("@t3tools/client-runtime/state/attachments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/attachments")>()),
  createAttachmentEnvironmentAtoms: () => ({}),
  runAttachmentUploadCycle,
}));

function setup(initialPhase: "reconnecting" | "connected") {
  vi.resetModules();
  runAttachmentUploadCycle.mockReset();
  const phase = Atom.make(initialPhase).pipe(Atom.keepAlive);
  const serverConfig = { environment: { capabilities: {} } };
  const config = Atom.make<typeof serverConfig | null>(serverConfig).pipe(Atom.keepAlive);
  const atoms = AtomRegistry.make();
  registry.current = atoms;
  phaseAtom.current = phase;
  configAtom.current = config;
  return { atoms, phase, config, serverConfig };
}

const photo = (id: string) => ({
  id,
  kind: "image" as const,
  path: `composer-attachments/${id}.png`,
  name: `${id}.png`,
  mimeType: "image/png",
  sizeBytes: 1,
  width: 1,
  height: 1,
  thumbnailPath: "",
});

it("uploads a picked attachment once, after its environment has reconnected", async () => {
  const { atoms, phase, config, serverConfig } = setup("reconnecting");
  runAttachmentUploadCycle.mockReturnValue(
    Effect.succeed({ status: "uploaded", attachmentId: "uploaded" }),
  );
  const { restoreDraftAttachments } = await import("./composerAttachments.ts");

  // Android drops the socket while a system picker covers the app; the pick lands before it is back.
  restoreDraftAttachments("draft", EnvironmentId.make("env"), [photo("attachment")]);
  expect(runAttachmentUploadCycle).not.toHaveBeenCalled();

  atoms.set(phase, "connected");
  expect(runAttachmentUploadCycle).toHaveBeenCalledTimes(1);

  atoms.set(phase, "reconnecting");
  atoms.set(config, null);
  atoms.set(config, serverConfig);
  atoms.set(phase, "connected");
  expect(runAttachmentUploadCycle).toHaveBeenCalledTimes(1);
});

it("resumes the fourth picked attachment when the environment reconnects", async () => {
  const { atoms, phase } = setup("connected");
  const queues = await import("@t3tools/client-runtime/state/attachment-uploads");
  using createdQueue = vi.spyOn(queues, "createAttachmentUploadRegistry");
  const { restoreDraftAttachments } = await import("./composerAttachments.ts");
  const transfers = Promise.withResolvers<void>();
  const firstThree = Promise.withResolvers<void>();
  let started = 0;
  runAttachmentUploadCycle.mockImplementation(() =>
    Effect.suspend((): Effect.Effect<AttachmentUploadCycleResult> => {
      if (atoms.get(phase) !== "connected") {
        return Effect.succeed({
          status: "failed",
          step: "mint",
          attachmentId: null,
          error: new Error("The environment is not connected."),
        });
      }
      if (++started === 3) firstThree.resolve();
      return Effect.promise(() => transfers.promise).pipe(
        Effect.as({ status: "uploaded", attachmentId: "uploaded" }),
      );
    }),
  );

  const environmentId = EnvironmentId.make("env");
  restoreDraftAttachments("draft", environmentId, ["one", "two", "three", "four"].map(photo));
  const queue = createdQueue.mock.results[0]?.value;
  if (queue === undefined) throw new Error("Composer upload queue was not created");
  try {
    await firstThree.promise;
    atoms.set(phase, "reconnecting");
    transfers.resolve();
    await queue.settled();
    atoms.set(phase, "connected");
    await queue.settled();

    expect(queue.status(`${environmentId}:four`)?.status).toBe("ready");
  } finally {
    queue.dispose();
    atoms.dispose();
  }
});
