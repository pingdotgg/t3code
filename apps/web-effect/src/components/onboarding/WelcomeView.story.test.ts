import * as Story from "effect/ui/testing/Story";
import { assert, it } from "@effect/vitest";
import { AgentSessionScanResult } from "@t3tools/contracts/agentSessions";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import { Toast } from "../../ui/index.ts";
import { WelcomeEvents, WelcomeMessage, WelcomeView } from "./WelcomeView.ts";

it("holds the page from Start until the landing, with apps/web's toast", () => {
  const s = Story.start(WelcomeView, {
    keybindings: [],
    primaryEnvironmentId: LOCAL_ENVIRONMENT_ID,
    environmentIds: [LOCAL_ENVIRONMENT_ID],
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
    primaryEnvironmentId: LOCAL_ENVIRONMENT_ID,
    environmentIds: [LOCAL_ENVIRONMENT_ID],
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
    primaryEnvironmentId: LOCAL_ENVIRONMENT_ID,
    environmentIds: [LOCAL_ENVIRONMENT_ID],
    setupInstanceId: null,
  });
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.send(WelcomeMessage.PressedStart());
  for (const pending of s.current.pending) s.keepPending(pending.command);
  return s;
};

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
    primaryEnvironmentId: LOCAL_ENVIRONMENT_ID,
    environmentIds: [LOCAL_ENVIRONMENT_ID],
    setupInstanceId: null,
  });
  const settle = () => {
    for (const pending of s.current.pending) s.keepPending(pending.command);
  };
  settle();
  s.send(WelcomeMessage.ReadResumeHash({ hash: "", canGoBack: false }));
  settle();
  const key = (path: string) => JSON.stringify([LOCAL_ENVIRONMENT_ID, path]);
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
  assert.strictEqual(saved?.key, `t3code:welcome-import-selection:${LOCAL_ENVIRONMENT_ID}`);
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
    key: `t3code:welcome-import-selection:${LOCAL_ENVIRONMENT_ID}`,
    value: null,
  });
});
