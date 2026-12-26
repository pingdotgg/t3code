import { RegistryContext } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProjectEntry } from "@t3tools/contracts/project";
import { useEffect } from "react";
import { act, render } from "../../../test/render";
import { expect, it, vi } from "vite-plus/test";

const { listEntries, mocks } = vi.hoisted(() => ({
  listEntries: vi.fn(),
  mocks: {
    reconnect: false,
    generation: 0,
    reachable: null as unknown as Atom.Writable<boolean>,
    connectedSession: null as unknown as Atom.Writable<number>,
  },
}));
vi.mock("~/connection/catalog", () => ({
  environmentCatalog: {
    sessionGenerationAtom: () => Atom.make((get) => get(mocks.connectedSession)),
  },
}));
vi.mock("~/state/projects", () => {
  const queries = new Map<string, ReturnType<typeof makeQuery>>();
  const makeQuery = (request: unknown) => Atom.make(Effect.promise(() => listEntries(request)));
  return {
    projectEnvironment: {
      listEntries: (request: unknown) =>
        mocks.reconnect
          ? Atom.make((get) =>
              get(mocks.reachable)
                ? AsyncResult.success({
                    entries: [{ path: "README.md", kind: "file" }],
                    truncated: false,
                  })
                : AsyncResult.failure(Cause.fail(new Error("Environment is reconnecting."))),
            )
          : (() => {
              const key = JSON.stringify([mocks.generation, request]);
              let query = queries.get(key);
              if (!query) {
                query = makeQuery(request);
                queries.set(key, query);
              }
              return query;
            })(),
    },
  };
});

import { useDirectoryEntries } from "./useDirectoryEntries";
import { useWorkspaceMutationRefresh } from "~/hooks/useWorkspaceMutationRefresh";
import { projectEnvironment } from "~/state/projects";

function setup() {
  mocks.reconnect = false;
  mocks.generation++;
  mocks.reachable = Atom.make(false);
  mocks.connectedSession = Atom.make(1);
  let view!: ReturnType<typeof useDirectoryEntries>;
  const calls: Array<{
    path: string;
    resolve: (entries: readonly ProjectEntry[]) => void;
    reject: (error: Error) => void;
  }> = [];
  let activeQueries = 0;
  let peakQueries = 0;
  function HookProbe({ mutationId = null }: { readonly mutationId?: string | null }) {
    const environmentId = EnvironmentId.make("files-test");
    const result = useDirectoryEntries(environmentId, "/workspace");
    useWorkspaceMutationRefresh({
      mutationId,
      refresh: result.refresh,
      resourceKey: `files:${environmentId}:/workspace`,
      skipInitial: result.initialRootFresh,
    });
    useEffect(() => {
      view = result;
    });
    return null;
  }

  async function settle(index: number, entries: readonly ProjectEntry[] = []) {
    await act(async () => calls[index]!.resolve(entries));
  }
  const fail = (index: number, error: Error) => act(async () => calls[index]!.reject(error));

  listEntries.mockReset().mockImplementation((request) => {
    activeQueries++;
    peakQueries = Math.max(peakQueries, activeQueries);
    return new Promise((resolve, reject) => {
      calls.push({
        path: request.input.directoryPath,
        resolve: (entries) => {
          activeQueries--;
          resolve({ entries });
        },
        reject: (error) => {
          activeQueries--;
          reject(error);
        },
      });
    });
  });
  return {
    Probe: ({ mutationId = null }: { readonly mutationId?: string | null }) => (
      <RegistryContext.Provider value={appAtomRegistry}>
        <HookProbe mutationId={mutationId} />
      </RegistryContext.Provider>
    ),
    settle,
    fail,
    calls,
    get view() {
      return view;
    },
    get activeQueries() {
      return activeQueries;
    },
    resetPeakQueries() {
      peakQueries = activeQueries;
    },
    get peakQueries() {
      return peakQueries;
    },
  };
}

it("rescans mutations during both the initial listing and the follow-up", async () => {
  const state = setup();
  // The hook probe does not navigate.
  await using _screen = await render(<state.Probe />, { router: false });
  await act(async () => state.view.refresh());
  await state.settle(0);
  expect(state.calls).toHaveLength(2);
  await act(async () => {
    state.view.refresh();
    state.view.refresh();
  });
  await state.settle(1);
  expect(state.calls).toHaveLength(3);
  const entry = { path: "latest.txt", kind: "file" } as const;
  await state.settle(2, [entry]);
  expect(state.view.entries).toEqual([entry]);
  expect(state.view.isPending).toBe(false);

  const folder = { path: "src", kind: "directory" } as const;
  const child = { path: "src/new.ts", kind: "file" } as const;
  await act(async () => {
    void state.view.load("src");
  });
  await state.settle(3, [child]);
  await act(async () => {
    void state.view.load("", true);
  });
  await state.settle(4, [folder]);
  expect(state.view.entries).toEqual([folder, child]);
});

it("retains the four-query concurrency bound across directories and refreshes", async () => {
  const folders = Array.from({ length: 8 }, (_, index) => ({
    path: `folder-${index}`,
    kind: "directory" as const,
  }));
  const state = setup();
  // The hook probe does not navigate.
  await using _screen = await render(<state.Probe />, { router: false });
  await state.settle(0, folders);
  await act(async () => {
    for (const folder of folders) void state.view.load(folder.path);
  });
  for (let index = 1; index < state.calls.length; index++) {
    await state.settle(index);
  }
  expect(state.activeQueries).toBe(0);
  const refreshStart = state.calls.length;
  state.resetPeakQueries();
  const refreshOnScreen = () => {
    state.view.refresh();
    for (const folder of folders) state.view.revalidate(folder.path);
  };
  await act(async () => refreshOnScreen());
  expect(state.peakQueries).toBe(4);
  expect(state.activeQueries).toBe(4);
  await act(async () => {
    for (let index = 0; index < 20; index++) refreshOnScreen();
  });
  for (let index = refreshStart; index < state.calls.length; index++) {
    await state.settle(index, state.calls[index]!.path === "" ? folders : []);
    expect(state.activeQueries).toBeLessThanOrEqual(4);
  }
  expect(state.peakQueries).toBe(4);
  expect(new Set(state.calls.map((call) => call.path)).size).toBe(9);
  for (const path of ["", ...folders.map((folder) => folder.path)]) {
    expect(state.calls.filter((call) => call.path === path).length).toBeLessThanOrEqual(3);
  }
  expect(state.view.isPending).toBe(false);
});

function ReconnectProbe() {
  const directory = useDirectoryEntries(EnvironmentId.make("env-files"), "/repo");
  return (
    <output>{directory.error ?? directory.entries.map((entry) => entry.path).join(",")}</output>
  );
}

it("reads a folder that failed while unreachable again once a new session is up", async () => {
  setup();
  mocks.reconnect = true;
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <ReconnectProbe />
    </RegistryContext.Provider>,
    // The hook probe does not navigate.
    { router: false },
  );
  await expect.element(screen.getByText("Environment is reconnecting.")).toBeInTheDocument();
  await act(() => {
    appAtomRegistry.set(mocks.reachable, true);
    appAtomRegistry.set(mocks.connectedSession, 2);
  });
  await expect.element(screen.getByText("README.md")).toBeInTheDocument();
});

it("skips a redundant mount refresh for an initial mutation token and refreshes on change", async () => {
  const state = setup();
  // The hook probe does not navigate.
  await using screen = await render(<state.Probe mutationId="mut-1" />, { router: false });
  expect(state.calls).toHaveLength(1);
  await state.settle(0, [{ path: "initial.txt", kind: "file" }]);
  expect(state.calls).toHaveLength(1);
  expect(state.view.entries).toEqual([{ path: "initial.txt", kind: "file" }]);
  expect(state.view.isPending).toBe(false);

  await screen.rerender(<state.Probe mutationId="mut-2" />);
  expect(state.calls).toHaveLength(2);
  await state.settle(1, [{ path: "updated.txt", kind: "file" }]);
  expect(state.calls).toHaveLength(2);
  expect(state.view.entries).toEqual([{ path: "updated.txt", kind: "file" }]);
  expect(state.view.isPending).toBe(false);
});

it("keeps the mount follow-up refresh when the initial root read joins a pending pre-mount atom", async () => {
  const state = setup();
  const rootAtom = projectEnvironment.listEntries({
    environmentId: EnvironmentId.make("files-test"),
    input: { cwd: "/workspace", directoryPath: "" },
  });
  const unmountPreMount = appAtomRegistry.mount(rootAtom);
  try {
    expect(state.calls).toHaveLength(1);
    // The hook probe does not navigate.
    await using _screen = await render(<state.Probe mutationId="mut-1" />, { router: false });
    expect(state.calls).toHaveLength(1);
    await state.settle(0, [{ path: "stale.txt", kind: "file" }]);
    expect(state.calls).toHaveLength(2);
    await state.settle(1, [{ path: "fresh.txt", kind: "file" }]);
    expect(state.view.entries).toEqual([{ path: "fresh.txt", kind: "file" }]);
    expect(state.view.isPending).toBe(false);
  } finally {
    unmountPreMount();
  }
});

it("reads again the listings a new explorer joins that a closed one left pending", async () => {
  const state = setup();
  // The hook probe does not navigate.
  await using screen = await render(<state.Probe key="closed" />, { router: false });
  await act(async () => {
    void state.view.load("src");
  });
  await screen.rerender(<state.Probe key="reopened" />);
  await act(async () => {
    void state.view.load("src");
  });
  expect(state.calls.map((call) => call.path)).toEqual(["", "src"]);

  const folder = { path: "src", kind: "directory" } as const;
  const known = { path: "src/a.ts", kind: "file" } as const;
  const added = { path: "src/b.ts", kind: "file" } as const;
  await state.settle(0, [folder]);
  await state.settle(1, [known]);
  expect(state.calls.map((call) => call.path)).toEqual(["", "src", "", "src"]);
  await state.settle(2, [folder]);
  await state.settle(3, [known, added]);
  expect(state.calls).toHaveLength(4);
  expect(state.view.entries).toEqual([folder, known, added]);
  expect(state.view.isPending).toBe(false);
});
