import { EnvironmentId, ThreadId, type DiscoveredLocalServer } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const shell = vi.hoisted(() => ({ openExternal: vi.fn(async (_url: string) => undefined) }));
const forwardState = vi.hoisted(() => ({ fail: false }));

vi.mock("~/env", () => ({ isElectron: true }));
vi.mock(import("../../state/portForwards"), async (importOriginal) => ({
  ...(await importOriginal()),
  canForwardPorts: () => true,
  useForwardLocality: () => "remote" as const,
  usePortForwards: () => [],
  forwardPort: (async (environmentId: string, remotePort: number) => {
    if (forwardState.fail) throw new Error("forward failed");
    return {
      environmentId,
      remotePort,
      localPort: 45000,
    };
  }) as never,
}));
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
}));
vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironment: (() => ({
    connection: { phase: "connected" },
    entry: { target: { _tag: "BearerConnectionTarget", connectionId: "saved:remote" } },
    serverConfig: null,
  })) as never,
}));
vi.mock(import("../../localApi"), async (importOriginal) => ({
  ...(await importOriginal()),
  readLocalApi: (() => ({ shell })) as never,
}));

vi.mock(import("../../portDiscoveryState"), async (importOriginal) => ({
  ...(await importOriginal()),
  useThreadDiscoveredPorts: () =>
    Array.from(
      { length: 10 },
      (_, index) =>
        ({
          pid: index,
          port: 3000 + index,
          url: `http://localhost:${3000 + index}`,
          terminal: null,
          processName: "node",
        }) as DiscoveredLocalServer,
    ),
}));

import { render } from "../../../test/render";
import { ThreadServersPanel } from "./ThreadServersPanel";

const panel = (threadId: string) => (
  <ThreadServersPanel
    environmentId={EnvironmentId.make("env")}
    threadId={ThreadId.make(threadId)}
  />
);

const reservedWindow = () => ({
  location: { href: "" },
  close: vi.fn(),
  opener: null as unknown,
});

const withDesktopBridge = (enabled: boolean): Disposable => {
  const previous = window.desktopBridge;
  if (enabled) {
    window.desktopBridge = {} as never;
  } else {
    delete window.desktopBridge;
  }
  return {
    [Symbol.dispose]() {
      if (previous === undefined) {
        delete window.desktopBridge;
      } else {
        window.desktopBridge = previous;
      }
    },
  };
};

const setup = (options: { failForward?: boolean } = {}) => {
  forwardState.fail = options.failForward ?? false;
  shell.openExternal.mockClear();
};

it("opens a remote server in the system browser through the forward a modified click starts", async () => {
  setup();
  using _desktop = withDesktopBridge(true);
  await using _screen = await render(panel("a"));
  await page.getByText("localhost:3000", { exact: true }).click({ modifiers: ["ControlOrMeta"] });
  await vi.waitFor(() =>
    expect(shell.openExternal).toHaveBeenCalledWith("http://localhost:45000/"),
  );
});

it("reserves a browser tab before the probe so a modified click is not blocked", async () => {
  setup();
  using _desktop = withDesktopBridge(false);
  const reserved = reservedWindow();
  await using _screen = await render(panel("a"));
  using openSpy = vi.spyOn(window, "open").mockReturnValue(reserved as unknown as Window);
  await page.getByText("localhost:3000", { exact: true }).click({ modifiers: ["ControlOrMeta"] });
  await vi.waitFor(() => expect(reserved.location.href).toBe("http://localhost:45000/"));
  expect(openSpy).toHaveBeenCalledWith("", "_blank");
  expect(reserved.opener).toBeNull();
  expect(reserved.close).not.toHaveBeenCalled();
  expect(shell.openExternal).not.toHaveBeenCalled();
});

it("closes the reserved browser tab when the forward fails", async () => {
  setup({ failForward: true });
  using _desktop = withDesktopBridge(false);
  const reserved = reservedWindow();
  await using _screen = await render(panel("a"));
  using _openSpy = vi.spyOn(window, "open").mockReturnValue(reserved as unknown as Window);
  await page.getByText("localhost:3000", { exact: true }).click({ modifiers: ["ControlOrMeta"] });
  await vi.waitFor(() => expect(reserved.close).toHaveBeenCalled());
  expect(reserved.location.href).toBe("");
});
