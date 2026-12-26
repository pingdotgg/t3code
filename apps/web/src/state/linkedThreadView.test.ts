import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";

import { linkedThreadSurface } from "../linkedThreadSurface";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { useConnectLinkedEnvironment } from "./linkedThreadView";

const pairing = vi.hoisted(() => ({
  navigate: vi.fn(),
  finish: vi.fn(),
}));

vi.mock("@effect/atom-react", () => ({
  useAtom: () => [{ phase: "idle" }, vi.fn()],
  useAtomSet: () => vi.fn(),
  useAtomValue: () => true,
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => pairing.navigate,
  useRouter: () => ({ state: { location: { href: "/env-1/thread-A" } } }),
}));
vi.mock("../connection/onboarding", () => ({
  connectPairing: "connect",
  getRemoteEnvironmentsDenial: async () => null,
  reachesEnvironment: "reaches",
}));
vi.mock("./peerLinks", () => ({
  peerLinkEnvironment: { pairClient: { permissionAtom: vi.fn() } },
}));
vi.mock("./use-atom-command", () => ({
  useAtomCommand: (command: unknown) => {
    if (command === "connect") return pairing.finish;
    if (command === "reaches") return async () => ({ _tag: "Success", value: true });
    return async () => ({
      _tag: "Success",
      value: {
        type: "credential",
        label: "Remote",
        urls: ["http://127.0.0.1:1234"],
        credential: "fixture",
      },
    });
  },
}));
vi.mock("./environments", () => ({}));
vi.mock("./query", () => ({}));
vi.mock("../lib/sideChatPane", () => ({}));

const ref = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-A"));

describe("useConnectLinkedEnvironment", () => {
  it.each([
    {
      choice: "switches tabs",
      act: () => useRightPanelStore.getState().activateSurface(ref, "diff"),
      navigations: 0,
      isOpen: true,
    },
    {
      choice: "hides the panel",
      act: () => useRightPanelStore.getState().close(ref),
      navigations: 0,
      isOpen: false,
    },
    { choice: "keeps the linked tab selected", navigations: 1, isOpen: true },
  ])(
    "respects the panel when the user $choice during pairing",
    async ({ act, navigations, isOpen }) => {
      const surface = linkedThreadSurface({
        viaEnvironmentId: ref.environmentId,
        environmentId: EnvironmentId.make("env-2"),
        threadId: ThreadId.make("remote"),
        label: "Remote",
        title: null,
      });
      useRightPanelStore.setState({ byThreadKey: {}, threadPanelVisibilityByThreadKey: {} });
      const store = useRightPanelStore.getState();
      store.open(ref, "diff");
      store.openLinkedThread(ref, surface);
      const requested = Promise.withResolvers<void>();
      const response = Promise.withResolvers<{ _tag: "Success" }>();
      pairing.navigate.mockClear();
      pairing.finish.mockImplementationOnce(() => {
        requested.resolve();
        return response.promise;
      });

      const result = useConnectLinkedEnvironment(ref, surface).connect();
      await requested.promise;
      act?.();
      response.resolve({ _tag: "Success" });

      expect(await result).toEqual({ type: "connected" });
      expect(pairing.navigate).toHaveBeenCalledTimes(navigations);
      expect(
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref),
      ).toMatchObject({
        activeSurfaceId: "diff",
        isOpen,
      });
    },
  );
});
