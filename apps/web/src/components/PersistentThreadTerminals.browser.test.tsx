import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";

import type { RightPanelSurface } from "../rightPanelStore";
import { useTerminalUiStateStore } from "../terminalUiStateStore";

// The drawer's module stays pending until the test lets it load.
const mocks = vi.hoisted(() => ({ drawerModule: Promise.withResolvers<void>() }));

function setup() {
  mocks.drawerModule = Promise.withResolvers<void>();
}

vi.mock(import("./ThreadTerminalDrawer"), async () => {
  await mocks.drawerModule.promise;
  return {
    default: ((props: { mode?: string; cwd: string; terminalIds: ReadonlyArray<string> }) => (
      <div data-testid="terminal-drawer">
        {props.mode} {props.cwd} {props.terminalIds.join(",")}
      </div>
    )) as never,
  };
});
vi.mock(import("../state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadShell: (() => ({
    environmentId: "environment-local",
    projectId: "project-1",
    worktreePath: "/repo/.worktrees/feature",
  })) as never,
  useProject: (() => ({ workspaceRoot: "/repo" })) as never,
}));
vi.mock(import("../state/terminalSessions"), () => ({
  useKnownTerminalSessions: (() => []) as never,
  useTerminalDrawerSessions: (() => undefined) as never,
}));

import { render } from "../../test/render";
import {
  PersistentThreadTerminalDrawer,
  PersistentThreadTerminalPanel,
} from "./PersistentThreadTerminals";

const threadRef = scopeThreadRef(
  EnvironmentId.make("environment-local"),
  ThreadId.make("thread-1"),
);
const surface = {
  id: "terminal:1",
  kind: "terminal",
  resourceId: "1",
  terminalIds: ["terminal-a", "terminal-b"],
  activeTerminalId: "terminal-a",
} satisfies RightPanelSurface;
const noop = () => {};

function panel(visible: boolean) {
  return (
    <PersistentThreadTerminalPanel
      visible={visible}
      threadRef={threadRef}
      surface={surface}
      launchContext={null}
      keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
      onAddTerminalContext={noop}
      onSplitTerminal={noop}
      onSplitTerminalVertical={noop}
      onNewTerminal={noop}
      onActiveTerminalChange={noop}
      onCloseTerminal={noop}
      splitShortcutLabel={undefined}
      splitVerticalShortcutLabel={undefined}
      newShortcutLabel={undefined}
      closeShortcutLabel={undefined}
    />
  );
}

function drawer() {
  return (
    <PersistentThreadTerminalDrawer
      threadRef={threadRef}
      threadId={threadRef.threadId}
      active
      composerHeight={0}
      launchContext={null}
      splitShortcutLabel={undefined}
      splitVerticalShortcutLabel={undefined}
      newShortcutLabel={undefined}
      closeShortcutLabel={undefined}
      keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
      onAddTerminalContext={noop}
    />
  );
}

describe("PersistentThreadTerminals", () => {
  it("renders no drawer and no panel until the terminal's code arrives", async () => {
    setup();
    useTerminalUiStateStore.getState().setTerminalOpen(threadRef, true);
    await using screen = await render(
      <>
        <div data-testid="drawer">{drawer()}</div>
        <div data-testid="panel">{panel(true)}</div>
      </>,
    );
    // Not even the grid that animates the drawer open: it would open empty, and the chat would
    // jump when the drawer filled it.
    expect(screen.getByTestId("drawer").element().childElementCount).toBe(0);
    expect(screen.getByTestId("panel").element().childElementCount).toBe(0);

    // A panel hidden and shown again while its code loads must not lose its terminals.
    for (const visible of [false, true]) {
      await screen.rerender(
        <>
          <div data-testid="drawer">{drawer()}</div>
          <div data-testid="panel">{panel(visible)}</div>
        </>,
      );
    }
    expect(screen.getByTestId("drawer").element().childElementCount).toBe(0);
    expect(screen.getByTestId("panel").element().childElementCount).toBe(0);

    mocks.drawerModule.resolve();

    await expect
      .element(screen.getByTestId("panel").getByTestId("terminal-drawer"))
      .toHaveTextContent("panel /repo/.worktrees/feature terminal-a,terminal-b");
    await expect
      .element(screen.getByTestId("drawer").getByTestId("terminal-drawer"))
      .toHaveTextContent("/repo/.worktrees/feature");
    // The drawer arrives inside its open grid, so the open animation runs with it.
    expect(screen.getByTestId("drawer").element().firstElementChild?.className).toContain(
      "grid-rows-[1fr]",
    );
  });
});
