import { it } from "@effect/vitest";
import { EnvironmentId, ThreadId, type DesktopNotchState } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { expect, vi } from "vite-plus/test";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { installNotch } from "./notch.ts";

const native = vi.hoisted(() => {
  const listeners = new Map<string, () => void>();
  const owner = {
    on: (event: string, listener: () => void) => listeners.set(event, listener),
    once: (event: string, listener: () => void) => listeners.set(event, listener),
    removeListener: (event: string) => listeners.delete(event),
  };
  return {
    listeners,
    owner,
    setState: vi.fn(),
    destroy: vi.fn(),
    makeNotchWindow: vi.fn(),
    create: vi.fn(),
  };
});

vi.mock("electron", () => ({ webContents: { fromId: () => native.owner } }));
vi.mock("../../notch/NotchWindow.ts", () => ({
  makeNotchWindow: native.makeNotchWindow.mockImplementation(() => ({
    setState: native.setState,
    destroy: native.destroy,
  })),
}));

const state: DesktopNotchState = {
  threads: [
    {
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-1"),
      title: "Add a contact page",
      project: "Website",
      tone: "approval",
      label: "Pending Approval",
    },
  ],
  moreCount: 0,
  labels: { open: "Open thread", dismiss: "Dismiss" },
};

it.effect(
  "creates the notch as an auxiliary window and hides it while its window recovers from a crash",
  () =>
    Effect.gen(function* () {
      const handlers = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* installNotch();
          const handler = handlers.get("desktop:set-notch-state")!;
          yield* Effect.promise(() => Promise.resolve(handler({ sender: { id: 1 } }, state)));
          expect(native.setState).toHaveBeenLastCalledWith(state);
          native.makeNotchWindow.mock.calls[0]![0].createWindow({});
          expect(native.create).toHaveBeenCalledWith({}, { auxiliary: true });

          native.listeners.get("render-process-gone")!();
          expect(native.setState).toHaveBeenLastCalledWith(null);
        }),
      ).pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(DesktopEnvironment.DesktopEnvironment, {
          dirname: "/app",
          path: { join: (...parts: Array<string>) => parts.join("/") },
        } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
        Effect.provideService(ElectronWindow.ElectronWindow, {
          create: (...args: Parameters<ElectronWindow.ElectronWindow["Service"]["create"]>) =>
            Effect.sync(() => native.create(...args)),
        } as unknown as ElectronWindow.ElectronWindow["Service"]),
        Effect.provide(
          DesktopIpc.layerTest({
            handle: (channel, handler) => {
              handlers.set(channel, handler);
            },
            removeHandler: (channel) => {
              handlers.delete(channel);
            },
            on: vi.fn(),
            removeAllListeners: vi.fn(),
          }),
        ),
      );
      expect(native.listeners.size).toBe(0);
      expect(native.destroy).toHaveBeenCalled();
    }),
);
