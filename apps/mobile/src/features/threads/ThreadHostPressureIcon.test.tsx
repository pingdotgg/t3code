import { act } from "react";
import { createRoot } from "react-dom/client";
import { RegistryContext } from "@effect/atom-react";
import {
  CALM_HOST_PRESSURE,
  EnvironmentId,
  ThreadId,
  type HostPressure,
  type ServerConfig,
} from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

const gtHookSpy = vi.hoisted(() => vi.fn());
const atomsRef = vi.hoisted(() => ({
  configs: null as Atom.Writable<ReadonlyMap<EnvironmentId, ServerConfig>> | null,
  presentations: null as Atom.Writable<
    ReadonlyMap<EnvironmentId, { readonly connection: { readonly phase: string } }>
  > | null,
}));

vi.mock("react-native", () => ({
  Pressable: () => null,
}));

vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: () => null,
}));

vi.mock("../../components/ui/Dialog", () => ({
  alert: vi.fn(),
}));

vi.mock("gt-react-native", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react-native")>();
  return {
    ...gt,
    useGT: gtHookSpy,
  };
});

vi.mock("../../state/server", async () => {
  const { Atom: ReactivityAtom } = await import("effect/reactivity");
  const configs = ReactivityAtom.make<ReadonlyMap<EnvironmentId, ServerConfig>>(new Map()).pipe(
    ReactivityAtom.keepAlive,
  );
  atomsRef.configs = configs;
  return { environmentServerConfigsAtom: configs };
});

vi.mock("../../state/presentation", async () => {
  const { Atom: ReactivityAtom } = await import("effect/reactivity");
  const presentations = ReactivityAtom.make<
    ReadonlyMap<EnvironmentId, { readonly connection: { readonly phase: string } }>
  >(new Map()).pipe(ReactivityAtom.keepAlive);
  atomsRef.presentations = presentations;
  return { environmentPresentations: { presentationsAtom: presentations } };
});

import {
  hostPressureCulpritsByThreadAtom,
  useThreadHostPressureNote,
  type ThreadHostPressureNote,
} from "./ThreadHostPressureIcon";

function makeServerConfig(hostPressure?: HostPressure): ServerConfig {
  return { hostPressure } as unknown as ServerConfig;
}

function mountTestRoot() {
  const doc = { nodeType: 9, addEventListener() {}, removeEventListener() {} };
  const container = {
    nodeType: 1,
    tagName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: doc,
    addEventListener() {},
    removeEventListener() {},
  };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc, HTMLIFrameElement: EventTarget });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(container as unknown as HTMLElement);
  return {
    root,
    [Symbol.dispose]() {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    },
  };
}

describe("ThreadHostPressureIcon", () => {
  it("returns one shared frozen empty map when no connected host has severe pressure and skips useGT on rows", async () => {
    using mounted = mountTestRoot();
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };

    const envId = EnvironmentId.make("env-1");
    const culpritId = ThreadId.make("thread-heavy");
    const normalId = ThreadId.make("thread-idle");

    registry.set(atomsRef.configs!, new Map());
    registry.set(atomsRef.presentations!, new Map());

    const emptyA = registry.get(hostPressureCulpritsByThreadAtom);
    expect(emptyA.size).toBe(0);
    expect(Object.isFrozen(emptyA)).toBe(true);

    // Non-severe host pressure returns the exact same shared EMPTY map instance.
    registry.set(
      atomsRef.configs!,
      new Map([
        [
          envId,
          makeServerConfig({
            ...CALM_HOST_PRESSURE,
            memory: "elevated",
            heaviestAgents: [
              {
                agent: "codex",
                threadId: culpritId,
                memoryBytes: 2 * 1024 * 1024 * 1024,
                cpuCores: 4,
              },
            ],
          }),
        ],
      ]),
    );
    expect(registry.get(hostPressureCulpritsByThreadAtom)).toBe(emptyA);

    const observed = new Map<string, ThreadHostPressureNote | null>();
    function RowProbe(props: { readonly threadId: ThreadId }) {
      observed.set(props.threadId, useThreadHostPressureNote(envId, props.threadId));
      return null;
    }

    await act(async () => {
      mounted.root.render(
        <RegistryContext value={registry}>
          <RowProbe threadId={culpritId} />
          <RowProbe threadId={normalId} />
        </RegistryContext>,
      );
    });

    expect(observed.get(culpritId)).toBeNull();
    expect(observed.get(normalId)).toBeNull();
    expect(gtHookSpy).not.toHaveBeenCalled();

    // Severe pressure while disconnected stays empty.
    await act(async () => {
      registry.set(
        atomsRef.configs!,
        new Map([
          [
            envId,
            makeServerConfig({
              ...CALM_HOST_PRESSURE,
              memory: "severe",
              heaviestAgents: [
                {
                  agent: "codex",
                  threadId: culpritId,
                  memoryBytes: 2 * 1024 * 1024 * 1024,
                  cpuCores: 4,
                },
              ],
            }),
          ],
        ]),
      );
      registry.set(
        atomsRef.presentations!,
        new Map([[envId, { connection: { phase: "reconnecting" } }]]),
      );
    });

    expect(registry.get(hostPressureCulpritsByThreadAtom)).toBe(emptyA);
    expect(observed.get(culpritId)).toBeNull();

    // Once connected, only the culprit row gets the formatted note (still zero useGT hook calls).
    await act(async () => {
      registry.set(
        atomsRef.presentations!,
        new Map([[envId, { connection: { phase: "connected" } }]]),
      );
    });

    expect(observed.get(normalId)).toBeNull();
    expect(observed.get(culpritId)).toEqual({
      title: "Memory is slowing agents down",
      detail: "Using 2.0 GB while memory is slowing agents down. Stopping it helps the rest.",
    });
    expect(gtHookSpy).not.toHaveBeenCalled();

    // CPU-ranked severe pressure formats core count plural cleanly.
    await act(async () => {
      registry.set(
        atomsRef.configs!,
        new Map([
          [
            envId,
            makeServerConfig({
              ...CALM_HOST_PRESSURE,
              cpu: "severe",
              heaviestAgents: [
                {
                  agent: "codex",
                  threadId: culpritId,
                  memoryBytes: 512 * 1024 * 1024,
                  cpuCores: 3,
                },
              ],
            }),
          ],
        ]),
      );
    });

    expect(observed.get(culpritId)).toEqual({
      title: "Machine overloaded",
      detail: "Using 3 cores while this machine is overloaded. Stopping it helps the rest.",
    });
    expect(gtHookSpy).not.toHaveBeenCalled();
  });
});
