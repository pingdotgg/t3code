import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DiscoveredLocalServer } from "@t3tools/contracts/preview";
import * as Option from "effect/Option";
import type * as Atom from "effect/reactivity/Atom";
import { Profiler } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const ENV_ID = EnvironmentId.make("env");

const makePresentation = (options?: {
  readonly localServerStop?: boolean;
  readonly revision?: number;
}) => ({
  connection: { phase: "connected" as const },
  entry: {
    target: {
      _tag: "BearerConnectionTarget" as const,
      connectionId: "saved:remote",
      label: "Remote",
    },
    profile: Option.none(),
    pinned: false,
  },
  serverConfig: {
    environment: {
      capabilities: {
        localServerStop: options?.localServerStop ?? false,
      },
    },
    revision: options?.revision ?? 0,
  },
});

const mocks = vi.hoisted(() => ({
  shell: { openExternal: vi.fn(async (_url: string) => undefined) },
  serverCount: 10,
  presentationAtom: null as Atom.Writable<ReturnType<typeof makePresentation> | null> | null,
}));

const servers: ReadonlyArray<DiscoveredLocalServer> = Array.from(
  { length: 10 },
  (_, index) =>
    ({
      pid: index,
      port: 3000 + index,
      url: `http://localhost:${3000 + index}`,
      terminal: null,
      processName: "node",
    }) as DiscoveredLocalServer,
);

vi.mock("~/env", () => ({ isElectron: true }));
vi.mock(import("../../state/portForwards"), async (importOriginal) => ({
  ...(await importOriginal()),
  canForwardPorts: () => true,
  useForwardLocality: () => "remote" as const,
  usePortForwards: () => [],
  forwardPort: (async (environmentId: string, remotePort: number) => ({
    environmentId,
    remotePort,
    localPort: 45000,
  })) as never,
}));
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
}));
vi.mock(import("../../state/presentation"), async (importOriginal) => {
  const { useAtomValue } = await import("@effect/atom-react");
  const { Atom: ReactivityAtom } = await import("effect/reactivity");
  const actual = await importOriginal();
  const presentationAtom = ReactivityAtom.make<ReturnType<typeof makePresentation> | null>(null);
  mocks.presentationAtom = presentationAtom;
  const presentationsAtom = ReactivityAtom.make((get) => {
    const presentation = get(presentationAtom);
    return presentation === null ? new Map() : new Map([[EnvironmentId.make("env"), presentation]]);
  });
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationAtom: (() => presentationAtom) as never,
      presentationsAtom: presentationsAtom as never,
    },
    useEnvironmentPresentation: (() => ({
      isReady: true,
      presentation: useAtomValue(presentationAtom),
    })) as never,
  };
});
vi.mock(import("../../state/preview"), async (importOriginal) => {
  const { Atom: ReactivityAtom } = await import("effect/reactivity");
  const actual = await importOriginal();
  return {
    ...actual,
    previewEnvironment: {
      ...actual.previewEnvironment,
      stopLocalServer: {
        ...actual.previewEnvironment.stopLocalServer,
        permissionAtom: (() => ReactivityAtom.make(true)) as never,
      },
    },
  };
});
vi.mock(import("../../localApi"), async (importOriginal) => ({
  ...(await importOriginal()),
  readLocalApi: (() => ({ shell: mocks.shell })) as never,
}));
vi.mock(import("../../portDiscoveryState"), async (importOriginal) => ({
  ...(await importOriginal()),
  useThreadDiscoveredPorts: () => servers.slice(0, mocks.serverCount),
}));

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { act, render } from "../../../test/render";
import { ThreadServersPanel } from "./ThreadServersPanel";

function setup(serverCount = 10) {
  mocks.serverCount = serverCount;
  appAtomRegistry.set(mocks.presentationAtom!, makePresentation());
  mocks.shell.openExternal.mockClear();
}

const panel = (threadId: string) => (
  <RegistryContext.Provider value={appAtomRegistry}>
    <ThreadServersPanel environmentId={ENV_ID} threadId={ThreadId.make(threadId)} />
  </RegistryContext.Provider>
);

it('shows a lone fifth server instead of a "Show 1 more" row', async () => {
  setup(5);
  await using screen = await render(panel("a"));
  await vi.waitFor(() => expect(screen.container.querySelectorAll("li").length).toBe(5));
  expect(screen.container.querySelectorAll("[data-thread-details-server-overflow]").length).toBe(0);
  expect(screen.container.textContent).not.toContain("Show");
});

it("labels a page by the rows it reveals, folding in a last lone server", async () => {
  setup(9);
  await using screen = await render(panel("a"));
  const count = (selector: string) => screen.container.querySelectorAll(selector).length;
  await vi.waitFor(() => expect(count("li")).toBe(4));
  await page.getByRole("button", { name: "Show 5 more" }).click();
  await vi.waitFor(() => expect(count("li")).toBe(9));
  expect(count("[data-thread-details-server-overflow]")).toBe(5);
  await page.getByRole("button", { name: "Show less" }).click();
  await vi.waitFor(() => expect(count("li")).toBe(4));
});

it("opens a remote server in the system browser through the forward a modified click starts", async () => {
  setup();
  await using _screen = await render(panel("a"));
  await page.getByText("localhost:3000", { exact: true }).click({ modifiers: ["ControlOrMeta"] });
  await vi.waitFor(() =>
    expect(mocks.shell.openExternal).toHaveBeenCalledWith("http://localhost:45000/"),
  );
});

it("skips re-renders on unrelated environment config updates when servers are listed", async () => {
  setup();

  let updateCommits = 0;
  await using _screen = await render(
    <Profiler
      id="ThreadServersPanel-with-servers"
      onRender={(_id, phase) => {
        if (phase === "update") updateCommits += 1;
      }}
    >
      {panel("b")}
    </Profiler>,
  );

  await expect.element(page.getByText("localhost:3000", { exact: true })).toBeVisible();
  updateCommits = 0;

  for (let revision = 1; revision <= 3; revision++) {
    await act(() => {
      appAtomRegistry.set(
        mocks.presentationAtom!,
        makePresentation({ localServerStop: false, revision }),
      );
    });
  }
  expect(updateCommits).toBe(0);

  // Real capability change still updates the UI.
  await act(() => {
    appAtomRegistry.set(
      mocks.presentationAtom!,
      makePresentation({ localServerStop: true, revision: 4 }),
    );
  });
  await expect
    .element(page.getByRole("button", { name: "Stop localhost:3000" }))
    .toBeInTheDocument();
});
