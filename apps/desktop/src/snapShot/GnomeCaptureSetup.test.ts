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
  [
    "missing metadata.json without GNOME record",
    async () => {
      await NodeFSP.mkdir(installedPath(), { recursive: true });
    },
    {},
    "not-installed",
    "restart-required",
  ],
  [
    "corrupt metadata.json with GNOME record",
    async () => {
      await NodeFSP.mkdir(installedPath(), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(installedPath(), "metadata.json"), "{broken");
    },
    { state: 3, version: 3 },
    "update-required",
    "error",
  ],
  [
    "missing payload file with valid metadata and GNOME record",
    async () => {
      await installGnomeCaptureBundle({ bundle, dataHome });
      await NodeFSP.rm(NodePath.join(installedPath(), "extension.js"));
    },
    { state: 1, version: 3 },
    "update-required",
    "enabled",
  ],
  [
    "payload symlink through regular file (ENOTDIR)",
    async () => {
      await installGnomeCaptureBundle({ bundle, dataHome });
      const blocker = NodePath.join(dataHome, "not-a-directory");
      await NodeFSP.writeFile(blocker, "file");
      await NodeFSP.rm(NodePath.join(installedPath(), "extension.js"));
      await NodeFSP.symlink(
        NodePath.join(blocker, "extension.js"),
        NodePath.join(installedPath(), "extension.js"),
      );
    },
    { state: 1, version: 3 },
    "update-required",
    "enabled",
  ],
] as const)(
  "recovers from damaged extension directory (%s)",
  async (_label, prepare, options, statusBefore, statusAfter) => {
    await prepare();
    const { setup } = fixture(options);
    expect((await setup.state()).status).toBe(statusBefore);
    await setup.perform("install-extension");
    expect((await NodeFSP.readdir(installedPath())).sort()).toEqual(
      [...GNOME_CAPTURE_FILES].sort(),
    );
    expect((await setup.state()).status).toBe(statusAfter);
    const backups = await NodeFSP.readdir(NodePath.join(dataHome, "t3code/extension-backups"));
    expect(backups.length).toBeGreaterThanOrEqual(1);
    setup.close();
  },
);

it.each([
  [
    "regular file",
    async () => {
      await NodeFSP.mkdir(NodePath.dirname(installedPath()), { recursive: true });
      await NodeFSP.writeFile(installedPath(), "not-a-dir");
    },
    {},
  ],
  [
    "dangling symlink",
    async () => {
      await NodeFSP.mkdir(NodePath.dirname(installedPath()), { recursive: true });
      await NodeFSP.symlink(NodePath.join(dataHome, "missing-bundle"), installedPath());
    },
    {},
  ],
  [
    "damaged symlinked directory without GNOME record",
    async () => {
      const external = NodePath.join(dataHome, "external-extension");
      await NodeFSP.mkdir(external, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(external, "metadata.json"), "{broken");
      await NodeFSP.mkdir(NodePath.dirname(installedPath()), { recursive: true });
      await NodeFSP.symlink(external, installedPath());
    },
    {},
  ],
  [
    "damaged symlinked directory with GNOME record",
    async () => {
      const external = NodePath.join(dataHome, "external-extension");
      await NodeFSP.mkdir(external, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(external, "metadata.json"), "{broken");
      await NodeFSP.mkdir(NodePath.dirname(installedPath()), { recursive: true });
      await NodeFSP.symlink(external, installedPath());
    },
    { state: 1, version: 3 },
  ],
  [
    "older valid symlinked directory",
    async () => {
      const external = NodePath.join(dataHome, "external-extension");
      await NodeFSP.mkdir(external, { recursive: true });
      for (const file of GNOME_CAPTURE_FILES) {
        await NodeFSP.copyFile(NodePath.join(bundle, file), NodePath.join(external, file));
      }
      await NodeFSP.writeFile(
        NodePath.join(external, "metadata.json"),
        JSON.stringify({
          uuid: GNOME_CAPTURE_UUID,
          version: 2,
          "shell-version": ["50"],
        }),
      );
      await NodeFSP.mkdir(NodePath.dirname(installedPath()), { recursive: true });
      await NodeFSP.symlink(external, installedPath());
    },
    { state: 1, version: 2 },
  ],
] as const)(
  "refuses non-directory and unrepairable symlink extension targets (%s)",
  async (_label, prepare, options) => {
    await prepare();
    const { setup } = fixture(options);
    const state = await setup.state();
    expect(state).toEqual({
      status: "error",
      message:
        "The extension installation is not a regular directory. Manage it in GNOME Extensions instead.",
    });
    await expect(setup.perform("install-extension")).rejects.toThrow(state.message);
    await expect(setup.perform("enable-extension")).rejects.toThrow(state.message);
    await expect(installGnomeCaptureBundle({ bundle, dataHome })).rejects.toThrow(state.message);
    setup.close();
  },
);

it.each([
  [
    "symlinked directory",
    async () => {
      await NodeFSP.mkdir(NodePath.dirname(installedPath()), { recursive: true });
      await NodeFSP.symlink(bundle, installedPath());
    },
    true,
  ],
  [
    "directory with symlinked files",
    async () => {
      await NodeFSP.mkdir(installedPath(), { recursive: true });
      for (const file of GNOME_CAPTURE_FILES) {
        await NodeFSP.symlink(NodePath.join(bundle, file), NodePath.join(installedPath(), file));
      }
    },
    false,
  ],
] as const)(
  "follows valid symlinks when checking and enabling (%s)",
  async (_label, prepare, refusesInstall) => {
    await prepare();
    const enabledFixture = fixture({ state: 1, version: 3 });
    expect((await enabledFixture.setup.state()).status).toBe("enabled");
    enabledFixture.setup.close();

    const disabledFixture = fixture({ state: 2, version: 3 });
    expect((await disabledFixture.setup.state()).status).toBe("disabled");
    await disabledFixture.setup.perform("enable-extension");
    expect(disabledFixture.call).toHaveBeenCalledWith(
      expect.objectContaining({ member: "EnableExtension" }),
    );
    disabledFixture.setup.close();

    if (refusesInstall) {
      await expect(installGnomeCaptureBundle({ bundle, dataHome })).rejects.toThrow(
        "The extension installation is not a regular directory. Manage it in GNOME Extensions instead.",
      );
    }
  },
);

it("keeps the downgrade guard when a newer extension version is installed", async () => {
  await installGnomeCaptureBundle({ bundle, dataHome });
  await NodeFSP.writeFile(
    NodePath.join(installedPath(), "metadata.json"),
    JSON.stringify({
      uuid: GNOME_CAPTURE_UUID,
      version: 4,
      "shell-version": ["50"],
    }),
  );
  const { setup } = fixture({ state: 1, version: 4 });
  expect((await setup.state()).status).toBe("enabled");
  await expect(installGnomeCaptureBundle({ bundle, dataHome })).rejects.toThrow(
    "A newer extension is installed. Update T3 Code instead of replacing it.",
  );
  setup.close();
});

it.each([
  [
    "missing payload with newer metadata",
    async () => {
      await NodeFSP.mkdir(installedPath(), { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(installedPath(), "metadata.json"),
        JSON.stringify({
          uuid: GNOME_CAPTURE_UUID,
          version: 4,
          "shell-version": ["50"],
        }),
      );
    },
    true,
  ],
  [
    "corrupt metadata with newer GNOME-reported version",
    async () => {
      await NodeFSP.mkdir(installedPath(), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(installedPath(), "metadata.json"), "{broken");
    },
    false,
  ],
] as const)(
  "reports damage without downgrading a newer extension (%s)",
  async (_label, prepare, rejectsDirectInstall) => {
    await prepare();
    const { setup } = fixture({ state: 1, version: 4 });
    const state = await setup.state();
    expect(state).toEqual({
      status: "error",
      message:
        "A newer extension is installed, but its files are incomplete or damaged. Update T3 Code or manage it in GNOME Extensions instead.",
    });
    await expect(setup.perform("install-extension")).rejects.toThrow(state.message);
    if (rejectsDirectInstall) {
      await expect(installGnomeCaptureBundle({ bundle, dataHome })).rejects.toThrow(
        "A newer extension is installed. Update T3 Code instead of replacing it.",
      );
    }
    setup.close();
  },
);
