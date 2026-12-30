// oxlint-disable effecttsgo/node-builtin-import -- Native extension installation uses isolated filesystem fixtures.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeEvents from "node:events";
import type { Message, MessageBus } from "dbus-next";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { GnomeCaptureSetup, installGnomeCaptureBundle } from "./GnomeCaptureSetup.ts";
import { GNOME_CAPTURE_FILES, GNOME_CAPTURE_UUID } from "./gnomeCaptureBundle.ts";

let dataHome: string;
const bundle = NodePath.resolve(import.meta.dirname, "../../gnome-extension");
const installedPath = () => NodePath.join(dataHome, "gnome-shell/extensions", GNOME_CAPTURE_UUID);
beforeEach(async () => {
  dataHome = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-gnome-setup-test-"));
});
afterEach(async () => {
  await NodeFSP.rm(dataHome, { recursive: true, force: true });
});

function fixture(
  options: {
    state?: number;
    version?: number;
    shell?: string;
    enabled?: boolean;
    accepted?: boolean;
    error?: string;
  } = {},
) {
  const call = vi.fn(async (message: Message) => ({
    body: [
      message.member === "GetAll"
        ? {
            ShellVersion: { value: options.shell ?? "50.0" },
            UserExtensionsEnabled: { value: options.enabled ?? true },
          }
        : message.member === "GetExtensionInfo"
          ? {
              ...(options.state === undefined ? {} : { state: { value: options.state } }),
              ...(options.version === undefined ? {} : { version: { value: options.version } }),
              error: { value: options.error ?? "" },
            }
          : (options.accepted ?? true),
    ],
  }));
  const disconnect = vi.fn();
  const bus = Object.assign(new NodeEvents.EventEmitter(), { call, disconnect });
  return {
    setup: new GnomeCaptureSetup({ bundle, dataHome }, bus as unknown as MessageBus),
    call,
    disconnect,
    bus,
  };
}

it("installs exactly the bundled payload offline and leaves other extensions alone", async () => {
  const other = NodePath.join(dataHome, "gnome-shell/extensions/other@example");
  await NodeFSP.mkdir(other, { recursive: true });
  await NodeFSP.writeFile(NodePath.join(other, "keep.txt"), "keep");
  await installGnomeCaptureBundle({ bundle, dataHome });
  expect((await NodeFSP.readdir(installedPath())).sort()).toEqual([...GNOME_CAPTURE_FILES].sort());
  for (const file of GNOME_CAPTURE_FILES) {
    expect(await NodeFSP.readFile(NodePath.join(installedPath(), file))).toEqual(
      await NodeFSP.readFile(NodePath.join(bundle, file)),
    );
  }
  expect(await NodeFSP.readFile(NodePath.join(other, "keep.txt"), "utf8")).toBe("keep");
});

it.each([
  [{ state: 1, version: 3 }, "enabled"],
  [{ state: 1, version: 2, shell: "51.0" }, "update-required"],
  [{ state: 2, version: 3, enabled: false }, "extensions-disabled"],
  [{ shell: "52.0" }, "unsupported"],
] as const)("reports GNOME setup state %j", async (options, status) => {
  const { setup, call } = fixture(options);
  expect((await setup.state()).status).toBe(status);
  expect(call.mock.calls.map(([message]) => message.member).sort()).toEqual([
    "GetAll",
    "GetExtensionInfo",
  ]);
  setup.close();
});

it("requires login for local installs and updates until the new version is loaded", async () => {
  await installGnomeCaptureBundle({ bundle, dataHome });
  for (const options of [{}, { state: 1, version: 1 }]) {
    const { setup } = fixture(options);
    expect((await setup.state()).status).toBe("restart-required");
    setup.close();
  }
  const { setup } = fixture({ state: 2, version: 3 });
  expect((await setup.state()).status).toBe("disabled");
  setup.close();
});

it.each([
  ["corrupt metadata", "metadata.json", "{broken", 2],
  ["missing payload", "extension.js", undefined, 3],
] as const)(
  "backs up and reinstalls a damaged extension once it stops (%s)",
  async (_label, file, content, state) => {
    await installGnomeCaptureBundle({ bundle, dataHome });
    const damagedFile = NodePath.join(installedPath(), file);
    if (content === undefined) await NodeFSP.rm(damagedFile);
    else await NodeFSP.writeFile(damagedFile, content);
    await NodeFSP.writeFile(NodePath.join(installedPath(), "keep.txt"), "keep");
    const running = fixture({ state: 1, version: 3 });
    expect((await running.setup.state()).status).toBe("enabled");
    running.setup.close();
    const { setup } = fixture({ state, version: 3 });
    expect((await setup.state()).status).toBe("update-required");

    await setup.perform("install-extension");

    expect(await NodeFSP.readFile(damagedFile)).toEqual(
      await NodeFSP.readFile(NodePath.join(bundle, file)),
    );
    const backups = NodePath.join(dataHome, "t3code/extension-backups");
    const [backup] = await NodeFSP.readdir(backups);
    expect(
      await NodeFSP.readFile(
        NodePath.join(backups, backup!, GNOME_CAPTURE_UUID, "keep.txt"),
        "utf8",
      ),
    ).toBe("keep");
    setup.close();
  },
);

it("uses a linked extension but never replaces it when damaged", async () => {
  const linked = NodePath.join(dataHome, "linked-extension");
  await NodeFSP.cp(bundle, linked, { recursive: true });
  await NodeFSP.mkdir(NodePath.dirname(installedPath()), { recursive: true });
  await NodeFSP.symlink(linked, installedPath());
  const { setup } = fixture({ state: 2, version: 3 });
  expect((await setup.state()).status).toBe("disabled");

  await NodeFSP.writeFile(NodePath.join(linked, "metadata.json"), "{broken");
  expect((await setup.state()).status).toBe("error");
  await expect(setup.perform("install-extension")).rejects.toThrow("not a regular directory");
  expect(await NodeFSP.readlink(installedPath())).toBe(linked);
  setup.close();
});

it.each([
  ["unreadable metadata, newer in GNOME", "metadata.json", "{broken", { state: 2, version: 4 }],
  ["missing payload, newer in GNOME", "extension.js", undefined, { state: 3, version: 4 }],
  [
    "incomplete metadata naming a newer version",
    "metadata.json",
    JSON.stringify({ uuid: GNOME_CAPTURE_UUID, version: 4 }),
    {},
  ],
] as const)(
  "does not downgrade a damaged extension (%s)",
  async (_label, file, content, options) => {
    await installGnomeCaptureBundle({ bundle, dataHome });
    const damagedFile = NodePath.join(installedPath(), file);
    if (content === undefined) await NodeFSP.rm(damagedFile);
    else await NodeFSP.writeFile(damagedFile, content);
    const { setup } = fixture(options);
    await expect(setup.perform("install-extension")).rejects.toThrow("A newer extension");
    expect(await NodeFSP.readFile(damagedFile, "utf8").catch(() => undefined)).toBe(content);
    setup.close();
  },
);
