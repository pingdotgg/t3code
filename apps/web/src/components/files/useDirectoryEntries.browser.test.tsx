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

function setup(cwd = "/workspace") {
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
  function HookProbe() {
    const result = useDirectoryEntries(EnvironmentId.make("files-test"), cwd);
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
    Probe: () => (
      <RegistryContext.Provider value={appAtomRegistry}>
        <HookProbe />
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

it("reloads stale ancestors once when revealing a file in a closed host folder", async () => {
  const state = setup("/host/workspace");
  await using _screen = await render(<state.Probe />, { router: false });
  const root = { path: "src", kind: "directory" } as const;
  const nested = { path: "src/lib", kind: "directory" } as const;
  const known = { path: "src/lib/known.ts", kind: "file" } as const;
  const added = { path: "src/lib/new.ts", kind: "file" } as const;

  await state.settle(0, [root]);
  await act(async () => void state.view.load("src"));
  await state.settle(1, [nested]);
  await act(async () => void state.view.load("src/lib"));
  await state.settle(2, [known]);

  await act(async () => {
    state.view.refresh();
    void state.view.load("src/lib");
    void state.view.load("src/lib");
  });
  expect(state.calls.map((call) => call.path)).toEqual(["", "src", "src/lib", "", "src/lib"]);
  expect(state.calls.every((call) => call.path === "" || call.path.startsWith("src"))).toBe(true);
  expect(state.calls.length).toBe(5);
  await state.settle(3, [root]);
  await state.settle(4, [known, added]);
  expect(state.view.entries).toEqual([root, nested, known, added]);
});

it("refreshes an in-flight stale folder before returning its next load", async () => {
  const state = setup();
  await using _screen = await render(<state.Probe />, { router: false });
  const folder = { path: "src", kind: "directory" } as const;
  const known = { path: "src/known.ts", kind: "file" } as const;
  const added = { path: "src/added.ts", kind: "file" } as const;

  await state.settle(0, [folder]);
  await act(async () => void state.view.load("src"));
  await act(async () => {
    state.view.refresh();
    void state.view.load("src");
  });
  expect(state.calls.map((call) => call.path)).toEqual(["", "src", ""]);

  await state.settle(2, [folder]);
  await state.settle(1, [known]);
  expect(state.calls.map((call) => call.path)).toEqual(["", "src", "", "src"]);
  await state.settle(3, [known, added]);
  expect(state.view.entries).toEqual([folder, known, added]);
});

it("reports a failed read when loading a loaded stale folder", async () => {
  const state = setup();
  await using _screen = await render(<state.Probe />, { router: false });
  const folder = { path: "src", kind: "directory" } as const;
  const known = { path: "src/known.ts", kind: "file" } as const;
  await state.settle(0, [folder]);
  await act(async () => void state.view.load("src"));
  await state.settle(1, [known]);

  await act(async () => {
    state.view.refresh();
    void state.view.load("src");
  });
  expect(state.calls.map((call) => call.path)).toEqual(["", "src", "", "src"]);
  await state.settle(2, [folder]);
  await state.fail(3, new Error("read failed"));
  expect(state.view.error).toBe("read failed");
  expect(state.view.entries).toEqual([folder, known]);
  expect(state.calls).toHaveLength(4);
});
