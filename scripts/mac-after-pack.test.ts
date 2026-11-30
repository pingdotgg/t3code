// @effect-diagnostics nodeBuiltinImport:off - Patches real files in a temporary app bundle.
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import afterPack, { assignMachOUuids } from "./mac-after-pack.ts";

const X86_64 = 0x01000007;
const ARM64 = 0x0100000c;
const STOCK_UUID = Buffer.from("4c4c448b55553144a137bc5609565491", "hex");
// Header (32) + LC_SEGMENT_64-sized filler command (16) + LC_UUID header (8).
const UUID_OFFSET = 56;

function command(id: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32LE(id, 0);
  header.writeUInt32LE(8 + payload.length, 4);
  return Buffer.concat([header, payload]);
}

const filler = () => command(0x19, Buffer.alloc(8, 0xaa));
const uuidCommand = () => command(0x1b, STOCK_UUID);

function thin(cpuType: number, commands = [filler(), uuidCommand(), filler()]): Buffer {
  const header = Buffer.alloc(32);
  header.writeUInt32LE(0xfeedfacf, 0);
  header.writeUInt32LE(cpuType, 4);
  header.writeUInt32LE(2, 12);
  header.writeUInt32LE(commands.length, 16);
  header.writeUInt32LE(
    commands.reduce((total, { length }) => total + length, 0),
    20,
  );
  return Buffer.concat([header, ...commands, Buffer.alloc(64, 0x5a)]);
}

function universal(slices: Buffer[], wide = false): Buffer {
  const entrySize = wide ? 32 : 20;
  const header = Buffer.alloc(256);
  header.writeUInt32BE(wide ? 0xcafebabf : 0xcafebabe, 0);
  header.writeUInt32BE(slices.length, 4);
  let offset = header.length;
  for (const [index, slice] of slices.entries()) {
    const entry = 8 + index * entrySize;
    header.writeUInt32BE(slice.readUInt32LE(4), entry);
    if (wide) {
      header.writeBigUInt64BE(BigInt(offset), entry + 8);
      header.writeBigUInt64BE(BigInt(slice.length), entry + 16);
    } else {
      header.writeUInt32BE(offset, entry + 8);
      header.writeUInt32BE(slice.length, entry + 12);
    }
    offset += slice.length;
  }
  return Buffer.concat([header, ...slices]);
}

const uuidAt = (binary: Buffer, sliceOffset = 0) =>
  binary.subarray(sliceOffset + UUID_OFFSET, sliceOffset + UUID_OFFSET + 16).toString("hex");

const withStockUuid = (binary: Buffer, sliceOffset = 0) => {
  const copy = Buffer.from(binary);
  STOCK_UUID.copy(copy, sliceOffset + UUID_OFFSET);
  return copy;
};

describe("assignMachOUuids", () => {
  it("replaces only the UUID, with a valid custom UUID, and leaves its input alone", () => {
    const stock = thin(ARM64);
    const before = Buffer.from(stock);
    const patched = assignMachOUuids(stock, "app");

    expect(uuidAt(patched)).not.toBe(STOCK_UUID.toString("hex"));
    expect(uuidAt(patched)).toMatch(/^.{12}8.{3}[89ab]/);
    expect(withStockUuid(patched)).toEqual(before);
    expect(stock).toEqual(before);
  });

  it("is repeatable, idempotent, and differs by seed and CPU", () => {
    const patched = assignMachOUuids(thin(ARM64), "app");

    expect(assignMachOUuids(thin(ARM64), "app")).toEqual(patched);
    expect(assignMachOUuids(patched, "app")).toEqual(patched);
    const uuids = [
      uuidAt(patched),
      uuidAt(assignMachOUuids(thin(ARM64), "other")),
      uuidAt(assignMachOUuids(thin(X86_64), "app")),
    ];
    expect(new Set(uuids).size).toBe(3);
  });

  it.each([false, true])(
    "patches every universal slice like its thin build (fat64: %s)",
    (wide) => {
      const slices = [thin(X86_64), thin(ARM64)];
      const stock = universal(slices, wide);
      const patched = assignMachOUuids(stock, "app");
      const secondOffset = 256 + slices[0]!.length;

      expect(uuidAt(patched, 256)).toBe(uuidAt(assignMachOUuids(slices[0]!, "app")));
      expect(uuidAt(patched, secondOffset)).toBe(uuidAt(assignMachOUuids(slices[1]!, "app")));
      expect(withStockUuid(withStockUuid(patched, 256), secondOffset)).toEqual(stock);
    },
  );

  it("rejects malformed and unsupported binaries", () => {
    const edit = (binary: Buffer, change: (binary: Buffer) => void) => {
      change(binary);
      return binary;
    };
    const cases: ReadonlyArray<[Buffer, RegExp]> = [
      [Buffer.alloc(4), /too short/],
      [Buffer.from("#!/bin/sh\nexec something else entirely"), /Not a 64-bit Mach-O/],
      [thin(7), /Unsupported Mach-O CPU type 0x7/],
      [thin(ARM64, [filler()]), /found 0/],
      [thin(ARM64, [uuidCommand(), uuidCommand()]), /found 2/],
      [thin(ARM64, [command(0x1b, Buffer.alloc(8))]), /LC_UUID has invalid size 16/],
      [thin(ARM64).subarray(0, 60), /out of bounds/],
      [edit(thin(ARM64), (b) => b.writeUInt32LE(9, 16)), /truncated/],
      [edit(thin(ARM64), (b) => b.writeUInt32LE(0, 36)), /invalid size 0/],
      [edit(thin(ARM64), (b) => b.writeUInt32LE(4096, 36)), /invalid size 4096/],
      [
        edit(thin(ARM64, [uuidCommand()]), (b) => b.writeUInt32LE(32, 20)),
        /do not fill their declared size/,
      ],
      [universal([]), /Malformed universal header/],
      [universal([thin(ARM64)]).subarray(0, 300), /out of bounds/],
      [
        edit(universal([thin(X86_64), thin(ARM64)]), (b) => b.writeUInt32BE(256, 8 + 20 + 8)),
        /overlap/,
      ],
      [universal([thin(X86_64), Buffer.alloc(64)]), /Not a 64-bit Mach-O/],
    ];
    for (const [binary, message] of cases) {
      expect(() => assignMachOUuids(binary, "app")).toThrow(message);
    }
  });
});

const HELPERS = ["", " (GPU)", " (Plugin)", " (Renderer)"];

async function packApp(root: string, product: string, id: string, electron: string) {
  const appOutDir = NodePath.join(root, `${product}-${electron}`);
  const contents = NodePath.join(appOutDir, `${product}.app`, "Contents");
  const executables = [
    NodePath.join(contents, "MacOS", product),
    ...HELPERS.map((suffix) => {
      const name = `${product} Helper${suffix}`;
      return NodePath.join(contents, "Frameworks", `${name}.app`, "Contents/MacOS", name);
    }),
  ];
  for (const executable of executables) {
    await NodeFSP.mkdir(NodePath.dirname(executable), { recursive: true });
    await NodeFSP.writeFile(executable, universal([thin(X86_64), thin(ARM64)]), { mode: 0o755 });
  }
  await NodeFSP.mkdir(NodePath.join(contents, "Frameworks/Electron Framework.framework"));
  const context = {
    appOutDir,
    electronPlatformName: "darwin",
    // electron-builder's Arch.universal, which the compile cache step never runs.
    arch: 4,
    packager: {
      appInfo: { id, productFilename: product },
      info: { framework: { version: electron } },
    },
  };
  return { context, executables };
}

describe("macOS afterPack", () => {
  it("gives every executable slice of every variant its own UUID and keeps modes", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-mac-after-pack-"));
    try {
      const variants = [
        await packApp(root, "T3 Code", "com.t3tools.t3code", "44.10.1"),
        await packApp(root, "T3 Code (Nightly)", "com.t3tools.t3code", "44.10.1"),
        await packApp(root, "T3 Code", "com.example.fork", "44.10.2"),
        await packApp(root, "T3 Code", "com.t3tools.t3code", "44.11.0"),
      ];
      const uuids = new Set<string>();
      const secondOffset = 256 + thin(X86_64).length;
      for (const { context, executables } of variants) {
        await afterPack(context);
        for (const executable of executables) {
          const binary = await NodeFSP.readFile(executable);
          uuids.add(uuidAt(binary, 256)).add(uuidAt(binary, secondOffset));
          if (HostProcess.Platform.defaultValue() !== "win32") {
            expect((await NodeFSP.stat(executable)).mode & 0o111).toBe(0o111);
          }
        }
      }
      expect(uuids.size).toBe(variants.length * (HELPERS.length + 1) * 2);
      expect(uuids).not.toContain(STOCK_UUID.toString("hex"));
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("names the executable it could not patch", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-mac-after-pack-"));
    try {
      const { context, executables } = await packApp(root, "T3 Code", "id", "44.10.1");
      await NodeFSP.writeFile(executables[0]!, "not a Mach-O executable, just some text");
      await expect(afterPack(context)).rejects.toThrow(executables[0]!);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("fails when the app has no helper apps", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-mac-after-pack-"));
    try {
      const { context, executables } = await packApp(root, "T3 Code", "id", "44.10.1");
      const frameworks = NodePath.join(NodePath.dirname(executables[0]!), "../Frameworks");
      await NodeFSP.rm(frameworks, { recursive: true });
      await NodeFSP.mkdir(frameworks);
      await expect(afterPack(context)).rejects.toThrow("No Electron helper apps");
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});
