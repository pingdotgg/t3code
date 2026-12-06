import { RegistryContext } from "@effect/atom-react";
import { serverUpdateStateAtom } from "@t3tools/client-runtime/state/server";
import { AuthSessionState, type EnvironmentId, ServerSelfUpdateError } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render, type Screen } from "../../test/render";

type SessionResult = AsyncResult.AsyncResult<AuthSessionState, Error>;
const testState = vi.hoisted(() => ({
  updateServer: vi.fn(),
  toast: vi.fn(),
  clipboard: vi.fn(),
  sessionAtom: null as unknown,
  serverVersions: new Map<string, string>(),
}));

vi.mock(import("~/hooks/useCopyToClipboard"), async (original) => ({
  ...(await original()),
  useCopyToClipboard: ((options: { onCopy: (context: { command: string }) => void }) => ({
    copyToClipboard: (command: string, context: { command: string }) => {
      testState.clipboard(command);
      options.onCopy(context);
    },
    isCopied: false,
  })) as never,
}));
vi.mock(import("~/state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentSession: {
      ...actual.environmentSession,
      sessionStateAtom: (() => testState.sessionAtom) as never,
    },
  };
});
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: (() =>
    new Map(
      [...testState.serverVersions].map(([id, serverVersion]) => [
        id,
        { environment: { serverVersion } },
      ]),
    )) as never,
}));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => testState.updateServer) as never,
}));
vi.mock(import("./ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: testState.toast } };
});

import { readConfirmDialogState, resetConfirmDialogForTests } from "~/confirmDialog";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { ConfirmDialogHost } from "./ConfirmDialogHost";
import {
  OutdatedServerUpdateAction,
  ServerUpdateAction,
  ServerUpdatesAction,
  type ServerUpdateOutcome,
  type ServerUpdateTarget,
  useServerUpdate,
} from "./ServerUpdateAction";

const decodeSessionState = Schema.decodeUnknownSync(AuthSessionState);

const legacyAuth = {
  policy: "remote-reachable",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["bearer-access-token"],
  sessionCookieName: "t3_session",
} as const;

const currentSession = {
  authenticated: true,
  scopes: ["environment:maintain"],
  auth: {
    ...legacyAuth,
    serverUpdateScope: "environment:maintain",
  },
} as const satisfies AuthSessionState;

const success = (method: "boot-service" | "desktop-app" = "boot-service", version = "0.0.31") =>
  AsyncResult.success({ targetVersion: version, method });

let sessionAtom: Atom.Writable<SessionResult>;

function setSession(session: SessionResult) {
  appAtomRegistry.set(sessionAtom, session);
}

function setup(): Disposable {
  testState.updateServer.mockReset();
  testState.toast.mockReset();
  testState.clipboard.mockReset();
  testState.serverVersions.clear();
  sessionAtom = Atom.make<SessionResult>(AsyncResult.success(currentSession));
  testState.sessionAtom = sessionAtom;
  resetConfirmDialogForTests();
  return { [Symbol.dispose]: resetConfirmDialogForTests };
}

function renderUpdate(element: ReactNode) {
  return render(
    <RegistryContext.Provider value={appAtomRegistry}>{element}</RegistryContext.Provider>,
  );
}

function button(screen: Screen, name?: string) {
  const buttons = [...screen.container.querySelectorAll("button")];
  return name === undefined
    ? buttons[0]
    : buttons.find((element) => element.textContent?.trim() === name);
}

async function click(screen: Screen, name?: string) {
  await act(async () => button(screen, name)!.click());
}

function renderAction(props: Partial<Parameters<typeof ServerUpdateAction>[0]> = {}) {
  return renderUpdate(
    <ServerUpdateAction
      environmentId={"env-test" as EnvironmentId}
      serverLabel="Test server"
      selfUpdate="boot-service"
      targetVersion="0.0.31"
      {...props}
    />,
  );
}

describe("ServerUpdateAction", () => {
  it.each([
    { serverUpdateScope: undefined, scopes: ["orchestration:operate"], allowed: true },
    { serverUpdateScope: undefined, scopes: ["orchestration:read"], allowed: false },
    {
      serverUpdateScope: "environment:maintain",
      scopes: ["orchestration:operate"],
      allowed: false,
    },
    {
      serverUpdateScope: "environment:maintain",
      scopes: ["environment:maintain"],
      allowed: true,
    },
  ] as const)(
    "uses the advertised update scope $serverUpdateScope with grant $scopes",
    async ({ serverUpdateScope, scopes, allowed }) => {
      using _state = setup();
      setSession(
        AsyncResult.success(
          decodeSessionState({
            ...currentSession,
            scopes,
            auth: {
              ...legacyAuth,
              ...(serverUpdateScope === undefined ? {} : { serverUpdateScope }),
            },
          }),
        ),
      );
      testState.updateServer.mockResolvedValue(success());

      await using screen = await renderAction();
      expect(button(screen, "Update")!.disabled).toBe(!allowed);
      await click(screen, "Update");

      expect(testState.updateServer).toHaveBeenCalledTimes(allowed ? 1 : 0);
    },
  );

  it("disables the action once maintenance access is removed", async () => {
    using _state = setup();
    await using screen = await renderAction();
    await act(() => setSession(AsyncResult.success({ ...currentSession, scopes: [] })));
    expect(button(screen, "Update")!.disabled).toBe(true);
    await click(screen, "Update");
    expect(testState.updateServer).not.toHaveBeenCalled();
  });
});

describe("ServerUpdatesAction", () => {
  const targets: ReadonlyArray<ServerUpdateTarget> = [
    {
      environmentId: "batch-a" as EnvironmentId,
      serverLabel: "Laptop",
      selfUpdate: "boot-service",
      targetVersion: "0.0.31",
    },
    {
      environmentId: "batch-b" as EnvironmentId,
      serverLabel: "Office",
      selfUpdate: "respawn",
      targetVersion: "0.0.31",
    },
    {
      environmentId: "batch-c" as EnvironmentId,
      serverLabel: "Manual",
      selfUpdate: null,
      targetVersion: "0.0.31",
    },
  ];

  const mount = (batch = targets) => renderUpdate(<ServerUpdatesAction targets={batch} />);

  it("names a failed machine while letting the other machine complete", async () => {
    using _state = setup();
    testState.updateServer
      .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Download failed"))))
      .mockResolvedValueOnce(success());
    await using screen = await mount();
    await click(screen, "Update all");

    expect(testState.updateServer).toHaveBeenCalledTimes(2);
    expect(testState.toast).toHaveBeenCalledWith({
      type: "error",
      title: "Laptop update failed",
      description: "Download failed",
    });
    expect(testState.toast).toHaveBeenCalledWith(
      expect.objectContaining({ type: "success", title: "Office updated" }),
    );
    expect(button(screen, "Update all")!.disabled).toBe(false);
  });

  it("skips a machine whose update would cross Stable and Nightly", async () => {
    using _state = setup();
    testState.serverVersions.set("batch-a", "0.0.30-nightly.20261001.1");
    testState.updateServer.mockResolvedValue(success());
    await using screen = await mount();
    await click(screen, "Update all");

    expect(testState.updateServer).toHaveBeenCalledTimes(1);
    expect(testState.toast).toHaveBeenCalledWith(
      expect.objectContaining({ type: "success", title: "Office updated" }),
    );
  });
});

describe("updating while work is running", () => {
  const refusal = (workingThreads: number, runningParts: number) =>
    AsyncResult.failure(
      Cause.fail(
        new ServerSelfUpdateError({
          reason: "Work is running on this server.",
          workInProgress: { workingThreads, runningParts },
        }),
      ),
    );

  const mount = () =>
    renderUpdate(
      <>
        <ServerUpdateAction
          environmentId={"env-test" as EnvironmentId}
          serverLabel="Test server"
          selfUpdate="boot-service"
          targetVersion="0.0.31"
        />
        <ConfirmDialogHost />
      </>,
    );

  const dialog = () => document.querySelector('[role="alertdialog"]');
  const answer = (name: string) =>
    act(async () =>
      [...dialog()!.querySelectorAll("button")]
        .find((element) => element.textContent?.trim() === name)!
        .click(),
    );
  const inputs = () => testState.updateServer.mock.calls.map(([request]) => request.input);
  const dialogButtons = () =>
    [...dialog()!.querySelectorAll("button")].map((element) => element.textContent?.trim());

  it("names the working threads and parts, then re-sends with force", async () => {
    using _state = setup();
    testState.updateServer.mockResolvedValueOnce(refusal(1, 2)).mockResolvedValueOnce(success());
    await using screen = await mount();
    await click(screen, "Update");

    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    const text = dialog()!.textContent;
    expect(text).toContain("Restart while work is running?");
    expect(text).toContain("1 thread is working");
    expect(text).toContain("2 parts are running in dispatch");
    expect(text).toContain(
      "Restarting stops them. Threads continue after the restart where they can, and dispatch checks its runs before starting more work.",
    );
    expect(dialogButtons()).toEqual(["Cancel", "Restart anyway"]);
    expect(readConfirmDialogState()).toMatchObject({ variant: "destructive" });
    expect(testState.updateServer).toHaveBeenCalledTimes(1);
    expect(testState.toast).not.toHaveBeenCalled();

    await answer("Restart anyway");

    expect(inputs()).toEqual([
      { targetVersion: "0.0.31" },
      { targetVersion: "0.0.31", force: true },
    ]);
    expect(testState.updateServer.mock.calls.map(([sent]) => sent.confirmsRunningWork)).toEqual([
      true,
      false,
    ]);
    expect(testState.toast.mock.calls).toEqual([
      [
        {
          type: "success",
          title: "Test server updated",
          description: "Reconnected on t3@0.0.31.",
        },
      ],
    ]);
  });

  it.each([
    { threads: 2, parts: 0, shown: "2 threads are working", absent: "in dispatch" },
    { threads: 0, parts: 1, shown: "1 part is running in dispatch", absent: "thread is working" },
  ])("names only what is working: $shown", async ({ threads, parts, shown, absent }) => {
    using _state = setup();
    testState.updateServer.mockResolvedValue(refusal(threads, parts));
    await using screen = await mount();
    await click(screen, "Update");

    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    expect(dialog()!.textContent).toContain(shown);
    expect(dialog()!.textContent).not.toContain(absent);
    expect(dialog()!.textContent).not.toContain("0 ");
    await answer("Cancel");
  });

  it("sends nothing more on cancel and leaves the update available", async () => {
    using _state = setup();
    testState.updateServer.mockResolvedValue(refusal(1, 0));
    await using screen = await mount();
    await click(screen, "Update");
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    await answer("Cancel");

    expect(testState.updateServer).toHaveBeenCalledTimes(1);
    expect(testState.toast).not.toHaveBeenCalled();
    expect(button(screen, "Update")!.disabled).toBe(false);
    await vi.waitFor(() => expect(dialog()).toBeNull());

    await click(screen, "Update");
    expect(testState.updateServer).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    await answer("Cancel");
  });

  it.each([
    {
      name: "another reason",
      result: AsyncResult.failure(Cause.fail(new Error("Download failed"))),
    },
    { name: "an empty refusal", result: refusal(0, 0) },
  ])("shows $name as a plain failure", async ({ result }) => {
    using _state = setup();
    testState.updateServer.mockResolvedValue(result);
    await using screen = await mount();
    await click(screen, "Update");

    expect(testState.toast).toHaveBeenCalledWith(
      expect.objectContaining({ type: "error", title: "Test server update failed" }),
    );
    expect(dialog()).toBeNull();
    expect(testState.updateServer).toHaveBeenCalledTimes(1);
  });

  it("reports a failed forced update without asking again", async () => {
    using _state = setup();
    testState.updateServer.mockResolvedValue(refusal(1, 0));
    await using screen = await mount();
    await click(screen, "Update");
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    await answer("Restart anyway");

    expect(testState.updateServer).toHaveBeenCalledTimes(2);
    expect(testState.toast.mock.calls).toEqual([
      [
        {
          type: "error",
          title: "Test server update failed",
          description: "Server update failed: Work is running on this server.",
        },
      ],
    ]);
    await vi.waitFor(() => expect(dialog()).toBeNull());
  });

  it("keeps Confirm on a confirm that names no action", async () => {
    using _state = setup();
    await using screen = await renderUpdate(
      <>
        <ServerUpdateAction
          environmentId={"env-test" as EnvironmentId}
          serverLabel="Test server"
          selfUpdate="desktop-managed"
          desktopAppUpdate
          targetVersion="0.0.31"
        />
        <ConfirmDialogHost />
      </>,
    );
    await click(screen, "Update");
    await vi.waitFor(() => expect(dialog()).not.toBeNull());

    expect(dialogButtons()).toEqual(["Cancel", "Confirm"]);
    await answer("Cancel");
    expect(testState.updateServer).not.toHaveBeenCalled();
  });

  it("reports a declined update as failed to a caller that tallies outcomes", async () => {
    using _state = setup();
    testState.updateServer.mockResolvedValue(refusal(1, 0));
    const outcomes: Array<Promise<ServerUpdateOutcome>> = [];
    function Run() {
      const update = useServerUpdate();
      return (
        <button
          type="button"
          onClick={() =>
            outcomes.push(
              update(
                {
                  environmentId: "env-test" as EnvironmentId,
                  serverLabel: "Test server",
                  selfUpdate: "boot-service",
                  targetVersion: "0.0.31",
                },
                { quiet: true },
              ),
            )
          }
        >
          Run
        </button>
      );
    }
    await using screen = await renderUpdate(
      <>
        <Run />
        <ConfirmDialogHost />
      </>,
    );
    await click(screen, "Run");
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    await answer("Cancel");

    expect(await outcomes[0]).toMatchObject({ status: "failed" });
  });

  it("offers the same confirm for a host that needs updating before it can connect", async () => {
    using _state = setup();
    const stateAtom = serverUpdateStateAtom("env-test" as EnvironmentId);
    using _mounted = { [Symbol.dispose]: appAtomRegistry.mount(stateAtom) };
    testState.updateServer
      .mockImplementationOnce(async () => {
        appAtomRegistry.set(stateAtom, {
          status: "failed",
          stage: "downloading",
          fromVersion: "0.0.30",
          targetVersion: "0.0.31",
          message: "Work is running on this server.",
        });
        return refusal(1, 0);
      })
      .mockResolvedValueOnce(success());
    await using screen = await renderUpdate(
      <>
        <OutdatedServerUpdateAction
          environmentId={"env-test" as EnvironmentId}
          serverLabel="Test server"
          fromVersion={undefined}
          targetVersion="0.0.31"
        />
        <ConfirmDialogHost />
      </>,
    );
    await click(screen, "Update");
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    expect(appAtomRegistry.get(stateAtom)).toEqual({ status: "idle" });
    expect(dialogButtons()).toEqual(["Cancel", "Restart anyway"]);
    await answer("Restart anyway");

    expect(inputs()).toEqual([
      { targetVersion: "0.0.31" },
      { targetVersion: "0.0.31", force: true },
    ]);
  });
});
