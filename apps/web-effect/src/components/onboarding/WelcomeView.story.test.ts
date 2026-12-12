import { Story } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import { AgentSessionScanResult, ProjectId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import { Toast } from "../../ui/index.ts";
import { WelcomeEvents, WelcomeMessage, WelcomeView } from "./WelcomeView.ts";
import { welcomeOffersPhone } from "./welcomeLogic.ts";

it("holds the page from Start until the landing, with apps/web's toast", () => {
  const s = Story.start(WelcomeView, {
    keybindings: [],
    primaryEnvironmentId: memoryEnvironmentId,
    environmentIds: [memoryEnvironmentId],
    setupInstanceId: null,
  });
  const settle = () => {
    for (const pending of s.current.pending) s.keepPending(pending.command);
  };
  settle();
  const held = () =>
    s.current.subscriptions().some((key) => key.startsWith("effect/ui/Router/blocked"));
  assert.isFalse(held());

  s.send(WelcomeMessage.PressedStart());
  settle();
  assert.isTrue(held());
  // No unload warning while it holds, as apps/web's blocker.
  assert.isTrue(s.current.subscriptions().some((key) => key.includes("welcome-finishing-unload")));

  const blockedKey = s.current
    .subscriptions()
    .find((key) => key.startsWith("effect/ui/Router/blocked"));
  s.subscription(blockedKey!, WelcomeMessage.TriedLeavingWhileFinishing()).sent(
    Toast.Owner,
    Toast.add({
      id: "welcome-finishing",
      variant: "info",
      title: "Finishing setup",
      description: "One moment.",
    }),
  );
  assert.isTrue(
    s.current.pending.some((pending) => pending.command.name === "t3/DeclineNavigation"),
  );
  settle();

  // The hold ends before the landing, whose own navigation goes through.
  s.send(WelcomeMessage.CompletedOnboarding({ project: null })).emitted(
    WelcomeEvents.Finished({ project: null }),
  );
  assert.isFalse(held());
});

it("lets go of the page when finishing setup fails", () => {
  const s = Story.start(WelcomeView, {
    keybindings: [],
    primaryEnvironmentId: memoryEnvironmentId,
    environmentIds: [memoryEnvironmentId],
    setupInstanceId: null,
  });
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.send(WelcomeMessage.PressedStart());
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.send(WelcomeMessage.FailedAction({ message: "Could not save" }));
  assert.isFalse(
    s.current.subscriptions().some((key) => key.startsWith("effect/ui/Router/blocked")),
  );
});

const projectA = ProjectId.make("project-a");
const progressOf = (threads: number) => ({
  attempts: {},
  imported: { "/work/a": projectA },
  withHistory: threads > 0 ? { "/work/a": projectA } : {},
  threads: { "/work/a": threads },
});

const started = () => {
  const s = Story.start(WelcomeView, {
    keybindings: [],
    primaryEnvironmentId: memoryEnvironmentId,
    environmentIds: [memoryEnvironmentId],
    setupInstanceId: null,
  });
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.send(WelcomeMessage.PressedStart());
  for (const pending of s.current.pending) s.keepPending(pending.command);
  return s;
};

it("lands in the project that brought history, with apps/web's count", () => {
  const s = started();
  s.send(
    WelcomeMessage.FinishedImport({
      progress: progressOf(12),
      selection: ["/work/a"],
      importedProjects: 1,
      skippedThreads: 0,
    }),
  );
  const complete = s.current.pending.find(
    (pending) => pending.command.name === "onboarding/CompleteSetup",
  );
  assert.deepInclude(complete?.command.args, {
    environmentId: memoryEnvironmentId,
    landing: projectA,
  });
  for (const pending of s.current.pending) s.keepPending(pending.command);
  const project = { environmentId: memoryEnvironmentId, projectId: projectA };
  s.send(WelcomeMessage.CompletedOnboarding({ project }))
    .emitted(WelcomeEvents.Finished({ project }))
    .sent(
      Toast.Owner,
      Toast.add({ id: "welcome-import-success", variant: "success", title: "Imported 12 threads" }),
    );
});

it("warns in apps/web's words when some history was not imported", () => {
  const s = started();
  s.send(
    WelcomeMessage.FinishedImport({
      progress: progressOf(1),
      selection: ["/work/a", "/work/b"],
      importedProjects: 1,
      skippedThreads: 3,
    }),
  );
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.send(WelcomeMessage.CompletedOnboarding({ project: null }))
    .emitted(WelcomeEvents.Finished({ project: null }))
    .sent(
      Toast.Owner,
      Toast.add({
        id: "welcome-import-warning",
        variant: "warning",
        title: "Some history was not imported",
        description: "Imported 1 thread. 3 threads could not be imported.",
        timeout: 0,
      }),
    );
});

it("keeps the import when setup can't be saved, so Start again resumes it", () => {
  const s = started();
  const progress = progressOf(2);
  s.send(
    WelcomeMessage.FinishedImport({
      progress,
      selection: ["/work/a"],
      importedProjects: 1,
      skippedThreads: 0,
    }),
  );
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.send(WelcomeMessage.FailedCompleteSetup()).sent(
    Toast.Owner,
    Toast.add({
      id: "welcome-complete-error",
      variant: "error",
      title: "Could not finish setup",
      description: "Your settings could not be saved. Try again.",
    }),
  );
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.send(WelcomeMessage.PressedStart());
  const again = s.current.pending.findLast(
    (pending) => pending.command.name === "onboarding/RunImport",
  );
  assert.deepInclude(again?.command.args, { progress });
});

const decodeScan = Schema.decodeSync(AgentSessionScanResult);
const scanOf = (paths: ReadonlyArray<string>) =>
  decodeScan({
    candidates: paths.map((path) => ({
      path,
      title: path.slice(path.lastIndexOf("/") + 1),
      sources: ["claudeAgent"],
      threadCount: 1,
      lastActiveAt: null,
      alreadyImported: false,
    })),
    scannedAt: "2026-11-26T00:00:00.000Z",
  });

it("keeps the project choices until setup finishes, as apps/web", () => {
  const s = Story.start(WelcomeView, {
    keybindings: [],
    primaryEnvironmentId: memoryEnvironmentId,
    environmentIds: [memoryEnvironmentId],
    setupInstanceId: null,
  });
  const settle = () => {
    for (const pending of s.current.pending) s.keepPending(pending.command);
  };
  settle();
  s.send(WelcomeMessage.ReadResumeHash({ hash: "" }));
  settle();
  const key = (path: string) => JSON.stringify([memoryEnvironmentId, path]);
  // A visit cut short picked "/work/a" from a list that had "/work/a" and "/work/b".
  s.send(
    WelcomeMessage.ReadImportSelection({
      selection: {
        knownKeys: [key("/work/a"), key("/work/b")],
        keys: [key("/work/a")],
        optedOut: false,
      },
    }),
  );
  // The stored choice reads agent history at once.
  assert.isTrue(
    s.current.pending.some((pending) => pending.command.name === "onboarding/ScanProjects"),
  );
  settle();
  s.send(
    WelcomeMessage.SucceededScanProjects({
      scan: scanOf(["/work/a", "/work/b"]),
      scannedAt: Date.parse("2026-11-26T00:00:00.000Z"),
    }),
  );
  assert.deepStrictEqual(s.current.model.picked, { "/work/a": true, "/work/b": false });

  s.send(WelcomeMessage.ToggledProject({ path: "/work/b", checked: true }));
  const saved = s.current.pending.findLast(
    (pending) => pending.command.name === "PersistStoredValue",
  )?.command.args as { readonly key: string; readonly value: string | null } | undefined;
  assert.strictEqual(saved?.key, `t3code:welcome-import-selection:${memoryEnvironmentId}`);
  assert.deepStrictEqual(JSON.parse(saved?.value ?? "null"), {
    knownKeys: [key("/work/a"), key("/work/b")],
    keys: [key("/work/a"), key("/work/b")],
    optedOut: false,
  });
  settle();

  // Finishing setup forgets them.
  s.send(WelcomeMessage.CompletedOnboarding({ project: null }));
  const cleared = s.current.pending.findLast(
    (pending) => pending.command.name === "PersistStoredValue",
  )?.command.args as { readonly key: string; readonly value: string | null } | undefined;
  assert.deepStrictEqual(cleared, {
    key: `t3code:welcome-import-selection:${memoryEnvironmentId}`,
    value: null,
  });
});

it("offers the phone only on the primary's page, as apps/web's welcomeOffersPhone", () => {
  assert.isTrue(welcomeOffersPhone({ isPrimary: true, canShare: true, policy: undefined }));
  // Another computer's Welcome sets up that computer; the phone joins the primary.
  assert.isFalse(welcomeOffersPhone({ isPrimary: false, canShare: true, policy: undefined }));
  assert.isFalse(welcomeOffersPhone({ isPrimary: true, canShare: false, policy: undefined }));
});
