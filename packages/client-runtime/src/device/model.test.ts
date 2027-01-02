import { expect, it, vi } from "vite-plus/test";
import { createDeviceModelSlot, resolveDeviceModelId, type DeviceModelSource } from "./model.ts";

const pro: DeviceModelSource = { id: "iphone-18-pro", url: "/pro.glb" };
const max: DeviceModelSource = { id: "iphone-18-pro-max", url: "/max.glb" };

function fixture() {
  const pending: {
    signal: AbortSignal;
    resolve: (model: { dispose: () => void }) => void;
    reject: (error: Error) => void;
  }[] = [];
  const install = vi.fn();
  const load = vi.fn(
    (_source: DeviceModelSource, signal: AbortSignal) =>
      new Promise<{ dispose: () => void }>((resolve, reject) =>
        pending.push({ signal, resolve, reject }),
      ),
  );
  const slot = createDeviceModelSlot({ load, install });
  return { slot, pending, install, load };
}

it("cancels superseded downloads and releases a late decoded model without installing it", async () => {
  const { slot, pending, install, load } = fixture();
  slot.set(pro);
  slot.set({ ...pro });
  expect(load).toHaveBeenCalledTimes(1);
  slot.set(max);
  expect(pending[0]!.signal.aborted).toBe(true);
  const latest = { dispose: vi.fn() };
  const stale = { dispose: vi.fn() };
  pending[1]!.resolve(latest);
  await Promise.resolve();
  pending[0]!.resolve(stale);
  await Promise.resolve();
  expect(install).toHaveBeenCalledExactlyOnceWith(latest);
  expect(stale.dispose).toHaveBeenCalledOnce();
  slot.set(null);
  expect(install).toHaveBeenLastCalledWith(null);
  expect(latest.dispose).toHaveBeenCalledOnce();
  slot.dispose();
  expect(latest.dispose).toHaveBeenCalledOnce();
});

it.each([
  ["ios", "iPhone Duo", "iphone-duo"],
  ["ios", "iPhone 18 Pro", "iphone-18-pro"],
  ["ios", "iPhone 18 Pro Max", "iphone-18-pro-max"],
  ["ios", "iPad Pro 13-inch (M5)", "ipad-pro-13-m5"],
  ["ios", "iPad Pro 13-inch (M5) (16GB)", "ipad-pro-13-m5"],
  ["ios", "iPhone 18 Pro – ClimaDay 1.3", null],
  ["android", "iPhone 18 Pro", null],
] as const)("maps %s %s to %s", (platform, name, id) => {
  expect(resolveDeviceModelId(platform, name)).toBe(id);
});
