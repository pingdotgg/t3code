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

async function damage(content: string | undefined, file = "metadata.json") {
  await installGnomeCaptureBundle({ bundle, dataHome });
  const path = NodePath.join(installedPath(), file);
  if (content === undefined) await NodeFSP.rm(path);
  else await NodeFSP.writeFile(path, content);
  return path;
}

it.each([
  ["malformed metadata", "{broken", {}],
  [
    "metadata missing a field GNOME requires",
    JSON.stringify({ uuid: GNOME_CAPTURE_UUID, version: 3, "shell-version": ["50"] }),
    {},
  ],
  ["metadata with an empty field GNOME requires", { name: "" }, {}],
  ["missing payload GNOME failed to load", "extension.js", { state: 3, version: 3 }],
] as const)("backs up and reinstalls a damaged extension (%s)", async (_label, change, options) => {
  const file = change === "extension.js" ? change : "metadata.json";
  const content =
    change === "extension.js"
      ? undefined
      : typeof change === "string"
        ? change
        : JSON.stringify({
            ...JSON.parse(await NodeFSP.readFile(NodePath.join(bundle, file), "utf8")),
            ...change,
          });
  const damaged = await damage(content, file);
  await NodeFSP.writeFile(NodePath.join(installedPath(), "keep.txt"), "keep");
  const { setup } = fixture(options);
  expect((await setup.state()).status).toBe("update-required");

  await setup.perform("install-extension");

  expect(await NodeFSP.readFile(damaged)).toEqual(
    await NodeFSP.readFile(NodePath.join(bundle, file)),
  );
  const backups = NodePath.join(dataHome, "t3code/extension-backups");
  const [backup] = await NodeFSP.readdir(backups);
  expect(
    await NodeFSP.readFile(NodePath.join(backups, backup!, GNOME_CAPTURE_UUID, "keep.txt"), "utf8"),
  ).toBe("keep");
  setup.close();
});

it("keeps a running damaged extension enabled and never replaces it", async () => {
  const damaged = await damage(JSON.stringify({ version: 2 }));
  const { setup } = fixture({ state: 1, version: 4 });
  expect((await setup.state()).status).toBe("enabled");
  await expect(setup.perform("install-extension")).rejects.toThrow("is running");
  expect(await NodeFSP.readFile(damaged, "utf8")).toBe(JSON.stringify({ version: 2 }));
  setup.close();
});

it("asks for a login once a missing payload is back, as GNOME's error is stale", async () => {
  await damage(undefined, "extension.js");
  const { setup } = fixture({ state: 3, version: 3, error: "Missing extension.js" });
  await setup.perform("install-extension");
  expect((await setup.state()).status).toBe("restart-required");
  setup.close();
});

it("never offers to replace a linked or non-directory installation", async () => {
  const linked = NodePath.join(dataHome, "linked-extension");
  await NodeFSP.cp(bundle, linked, { recursive: true });
  await NodeFSP.rm(NodePath.join(linked, "extension.js"));
  await NodeFSP.mkdir(NodePath.dirname(installedPath()), { recursive: true });
  await NodeFSP.symlink(linked, installedPath());
  const { setup } = fixture({ state: 3, version: 3 });
  expect((await setup.state()).message).toContain("not a regular directory");

  await NodeFSP.rm(installedPath());
  await NodeFSP.writeFile(installedPath(), "file");
  expect((await setup.state()).message).toContain("not a regular directory");
  setup.close();
});

it("shows GNOME's error for an intact extension that failed to load", async () => {
  await installGnomeCaptureBundle({ bundle, dataHome });
  const { setup } = fixture({ state: 3, version: 3, error: "boom" });
  expect(await setup.state()).toEqual({ status: "error", message: "boom" });
  setup.close();
});

it("does not downgrade a newer extension with a missing payload", async () => {
  await damage(undefined, "extension.js");
  const { setup } = fixture({ state: 3, version: 4 });
  await expect(setup.perform("install-extension")).rejects.toThrow("A newer extension");
  expect(await NodeFSP.readdir(installedPath())).not.toContain("extension.js");
  setup.close();
});

it.each([
  ["malformed metadata, newer in GNOME", "{broken", { state: 2, version: 4 }],
  [
    "incomplete metadata naming a newer version",
    JSON.stringify({ uuid: GNOME_CAPTURE_UUID, version: 4 }),
    {},
  ],
] as const)("does not downgrade a damaged extension (%s)", async (_label, content, options) => {
  const damaged = await damage(content);
  const { setup } = fixture(options);
  await expect(setup.perform("install-extension")).rejects.toThrow("A newer extension");
  expect(await NodeFSP.readFile(damaged, "utf8")).toBe(content);
  setup.close();
});
