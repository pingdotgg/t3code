import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ThreadId, type DiscoveredLocalServer } from "@t3tools/contracts";
import * as Option from "effect/Option";
import type { Atom } from "effect/reactivity";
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
  servers: [] as ReadonlyArray<DiscoveredLocalServer>,
  presentationAtom: null as Atom.Writable<ReturnType<typeof makePresentation> | null> | null,
}));

const defaultServers: ReadonlyArray<DiscoveredLocalServer> = Array.from(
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
  useThreadDiscoveredPorts: () => mocks.servers,
}));

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { act, render } from "../../../test/render";
import { ThreadServersPanel } from "./ThreadServersPanel";

function setup(options?: {
  readonly servers?: ReadonlyArray<DiscoveredLocalServer>;
  readonly localServerStop?: boolean;
}) {
  mocks.servers = options?.servers ?? defaultServers;
  appAtomRegistry.set(
    mocks.presentationAtom!,
    makePresentation({ localServerStop: options?.localServerStop ?? false, revision: 0 }),
  );
  mocks.shell.openExternal.mockClear();
}

const panel = (threadId: string) => (
  <RegistryContext.Provider value={appAtomRegistry}>
    <ThreadServersPanel environmentId={ENV_ID} threadId={ThreadId.make(threadId)} />
  </RegistryContext.Provider>
);

it("opens a remote server in the system browser through the forward a modified click starts", async () => {
  setup();
  await using _screen = await render(panel("a"));
  await page.getByText("localhost:3000", { exact: true }).click({ modifiers: ["ControlOrMeta"] });
  await vi.waitFor(() =>
    expect(mocks.shell.openExternal).toHaveBeenCalledWith("http://localhost:45000/"),
  );
});

it("skips re-renders on unrelated environment config updates when servers are listed", async () => {
  setup({ localServerStop: false });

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

  for (let revision = 1; revision <= 20; revision++) {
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
      makePresentation({ localServerStop: true, revision: 21 }),
    );
  });
  await expect
    .element(page.getByRole("button", { name: "Stop localhost:3000" }))
    .toBeInTheDocument();
});

it("does not subscribe to environment updates when the thread has no discovered servers", async () => {
  setup({ servers: [] });

  let updateCommits = 0;
  await using _screen = await render(
    <Profiler
      id="ThreadServersPanel-empty"
      onRender={(_id, phase) => {
        if (phase === "update") updateCommits += 1;
      }}
    >
      {panel("c")}
    </Profiler>,
  );

  updateCommits = 0;

  for (let revision = 1; revision <= 20; revision++) {
    await act(() => {
      appAtomRegistry.set(
        mocks.presentationAtom!,
        makePresentation({ localServerStop: revision % 2 === 0, revision }),
      );
    });
  }
  expect(updateCommits).toBe(0);
});

it("preserves list expansion state across temporary empty server discovery results", async () => {
  setup();
  await using screen = await render(panel("d"));
  await page.getByRole("button", { name: "Show 4 more" }).click();
  await expect.element(page.getByText("localhost:3004", { exact: true })).toBeVisible();

  mocks.servers = [];
  await screen.rerender(panel("d"));
  await expect.element(page.getByText("localhost:3004", { exact: true })).not.toBeInTheDocument();

  mocks.servers = defaultServers;
  await screen.rerender(panel("d"));
  await expect.element(page.getByText("localhost:3004", { exact: true })).toBeVisible();
});
