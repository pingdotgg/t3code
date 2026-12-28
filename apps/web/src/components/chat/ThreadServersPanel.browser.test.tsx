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
  presentationAtom: null as Atom.Writable<ReturnType<typeof makePresentation> | null> | null,
}));

const servers: ReadonlyArray<DiscoveredLocalServer> = Array.from({ length: 10 }, (_, index) => ({
  host: "localhost",
  pid: index === 1 ? null : 12680 + index,
  port: 3000 + index,
  url: `http://localhost:${3000 + index}`,
  terminal: null,
  processName: "node",
}));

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
  useThreadDiscoveredPorts: ({ threadId }) => (threadId === "empty" ? [] : servers),
}));

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { act, render } from "../../../test/render";
import { ThreadServersPanel } from "./ThreadServersPanel";

function setup() {
  appAtomRegistry.set(mocks.presentationAtom!, makePresentation());
  mocks.shell.openExternal.mockClear();
}

const panel = (threadId: string) => (
  <RegistryContext.Provider value={appAtomRegistry}>
    <ThreadServersPanel environmentId={ENV_ID} threadId={ThreadId.make(threadId)} />
  </RegistryContext.Provider>
);

it("opens a remote server in the system browser through the forward a modified click starts", async () => {
  setup();
  await using screen = await render(panel("a"));
  const section = screen.getByRole("region", { name: "Servers and ports" });
  await section
    .getByRole("button", { name: /localhost:3000.*node.*PID 12680/ })
    .click({ modifiers: ["ControlOrMeta"] });
  await vi.waitFor(() =>
    expect(mocks.shell.openExternal).toHaveBeenCalledWith("http://localhost:45000/"),
  );
});

it("keeps the current environment’s ports accessible after switching to a thread without servers", async () => {
  setup();
  await using screen = await render(panel("a"));
  await screen.rerender(panel("empty"));
  const section = screen.getByRole("region", { name: "Servers and ports" });
  await expect.element(section.getByRole("list")).not.toBeInTheDocument();
  await section.getByRole("button", { name: "All listening ports" }).click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location).toMatchObject({
      pathname: "/system",
      search: { environmentId: ENV_ID, tab: "ports" },
    }),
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
  await expect
    .element(page.getByRole("button", { name: "Stop localhost:3001" }))
    .not.toBeInTheDocument();
});
