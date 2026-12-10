import { describe, expect, it } from "vite-plus/test";

import { resolveWaylandSocketPath } from "./WaylandClipboardThread.ts";
import {
  DATA_CONTROL_DEVICE_OP_SET_SELECTION,
  DATA_CONTROL_MANAGER_OP_CREATE_DATA_SOURCE,
  DATA_CONTROL_SOURCE_OP_OFFER,
  WL_DISPLAY_ID,
  WL_DISPLAY_OP_GET_REGISTRY,
  WL_DISPLAY_OP_SYNC,
  encodeCreateDataSource,
  encodeDataDeviceSetSelection,
  encodeDataSourceOffer,
  encodeDisplayGetRegistry,
  encodeDisplaySync,
  encodeRegistryBind,
  parseRegistryGlobal,
  parseWaylandMessages,
  readWaylandString,
} from "./waylandClipboardProtocol.ts";

describe("waylandClipboardProtocol", () => {
  it("encodes and parses aligned Wayland request batches across split chunks", () => {
    const batch = Buffer.concat([
      encodeDisplayGetRegistry(2),
      encodeCreateDataSource(4, 6),
      encodeDataSourceOffer(6, "image/png"),
      encodeDataDeviceSetSelection(5, 6),
      encodeDisplaySync(7),
    ]);

    const firstHalf = parseWaylandMessages(batch.subarray(0, 14));
    expect(firstHalf.messages).toHaveLength(1);
    expect(firstHalf.messages[0]).toMatchObject({
      objectId: WL_DISPLAY_ID,
      opcode: WL_DISPLAY_OP_GET_REGISTRY,
    });

    const rest = parseWaylandMessages(Buffer.concat([firstHalf.remainder, batch.subarray(14)]));
    expect(rest.remainder.byteLength).toBe(0);
    expect(rest.messages.map((message) => [message.objectId, message.opcode])).toEqual([
      [4, DATA_CONTROL_MANAGER_OP_CREATE_DATA_SOURCE],
      [6, DATA_CONTROL_SOURCE_OP_OFFER],
      [5, DATA_CONTROL_DEVICE_OP_SET_SELECTION],
      [WL_DISPLAY_ID, WL_DISPLAY_OP_SYNC],
    ]);
    expect(readWaylandString(rest.messages[1]!.payload, 0)?.value).toBe("image/png");
  });

  it("encodes wl_registry.bind and parses wl_registry.global payloads", () => {
    const bindMsg = encodeRegistryBind(2, 19, "ext_data_control_manager_v1", 1, 4);
    const parsed = parseWaylandMessages(bindMsg);
    expect(parsed.messages).toHaveLength(1);
    const payload = parsed.messages[0]!.payload;
    expect(payload.readUInt32LE(0)).toBe(19);
    const iface = readWaylandString(payload, 4);
    expect(iface?.value).toBe("ext_data_control_manager_v1");
    expect(payload.readUInt32LE(iface!.nextOffset)).toBe(1);
    expect(payload.readUInt32LE(iface!.nextOffset + 4)).toBe(4);

    // wl_registry.global has the same (name, interface, version) layout as the first 3 bind args.
    const global = parseRegistryGlobal(payload.subarray(0, iface!.nextOffset + 4));
    expect(global).toEqual({
      name: 19,
      interfaceName: "ext_data_control_manager_v1",
      version: 1,
    });

    // Reject oversized unsigned lengths that would wrap negative under 32-bit bitwise alignment.
    const oversized = Buffer.alloc(16);
    oversized.writeUInt32LE(0xfffffffd, 4);
    expect(readWaylandString(oversized, 4)).toBeNull();
    expect(parseRegistryGlobal(oversized)).toBeNull();
  });

  it("resolves Wayland socket paths from XDG_RUNTIME_DIR or absolute WAYLAND_DISPLAY", () => {
    expect(
      resolveWaylandSocketPath({ WAYLAND_DISPLAY: "wayland-1", XDG_RUNTIME_DIR: "/run/user/1000" }),
    ).toBe("/run/user/1000/wayland-1");
    expect(resolveWaylandSocketPath({ WAYLAND_DISPLAY: "/tmp/custom-wayland-0" })).toBe(
      "/tmp/custom-wayland-0",
    );
    expect(resolveWaylandSocketPath({ WAYLAND_DISPLAY: "wayland-1" })).toBeNull();
    expect(resolveWaylandSocketPath({ XDG_RUNTIME_DIR: "/run/user/1000" })).toBeNull();
  });
});
