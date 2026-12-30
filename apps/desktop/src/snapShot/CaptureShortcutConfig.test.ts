// oxlint-disable effecttsgo/node-builtin-import -- Isolated config fixtures, never the user's desktop.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import { afterEach, beforeEach, expect, it as test, vi } from "vite-plus/test";
import { CaptureShortcutConfig } from "./CaptureShortcutConfig.ts";
import { captureConfigBinding } from "./captureConfigEdit.ts";

// oxlint-disable-next-line t3code/no-global-process-runtime -- Test collection checks the host before starting these Linux-native filesystem tests.
const it = test.runIf(process.platform === "linux");
let directory: string;
let path: string;
let setup: CaptureShortcutConfig;
const tools = {
  validateNiri: vi.fn<(path: string) => Promise<void>>(),
  hyprlandBindings:
    vi.fn<() => Promise<{ modmask: number; key: string; dispatcher: string; arg: string }[]>>(),
  reloadHyprland: vi.fn<() => Promise<void>>(),
};
const appId = "com.t3tools.T3Code";
const install = { operation: "install", chooseFile: false } as const;
const target = () => ({ desktop: "niri" as const, path, appId });
beforeEach(async () => {
  directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-capture-config-"));
  path = NodePath.join(directory, "config.kdl");
  await NodeFSP.writeFile(path, "binds {\n    Mod+Q { quit; }\n}\n", { mode: 0o640 });
  tools.validateNiri.mockReset().mockResolvedValue(undefined);
  tools.hyprlandBindings.mockReset().mockResolvedValue([]);
  tools.reloadHyprland.mockReset().mockResolvedValue(undefined);
  setup = new CaptureShortcutConfig(NodeOS.homedir(), tools);
});
afterEach(async () => {
  await NodeFSP.rm(directory, { recursive: true, force: true });
});

it("reads without writing, then applies only the approved diff with a backup", async () => {
  const before = await NodeFSP.readFile(path, "utf8");
  const preview = await setup.preview(target(), install);
  expect(await NodeFSP.readFile(path, "utf8")).toBe(before);
  expect(await NodeFSP.readdir(directory)).toEqual(["config.kdl"]);
  expect(tools.validateNiri).not.toHaveBeenCalled();
  expect(preview.before).toBe(before);
  expect(preview.after).toContain("Ctrl+Shift+2");
  const applied = await setup.apply(preview.id, "niri");
  expect(await NodeFSP.readFile(path, "utf8")).toBe(preview.after);
  expect(await NodeFSP.readFile(applied.backupPath!, "utf8")).toBe(before);
  expect((await NodeFSP.stat(path)).mode & 0o777).toBe(0o640);
  expect(tools.validateNiri).toHaveBeenCalledOnce();
  await expect(setup.apply(preview.id, "niri")).rejects.toThrow("expired");
});
it("does not overwrite edits made after preview", async () => {
  const preview = await setup.preview(target(), install);
  await NodeFSP.appendFile(path, "// edited elsewhere\n");
  await expect(setup.apply(preview.id, "niri")).rejects.toThrow("changed since");
  expect(await NodeFSP.readFile(path, "utf8")).toBe(preview.before + "// edited elsewhere\n");
  expect(await NodeFSP.readdir(directory)).toEqual(["config.kdl"]);
});
it("preserves symlink-managed dotfiles and identifies their actual target", async () => {
  const link = NodePath.join(directory, "linked.kdl");
  await NodeFSP.symlink(path, link);
  const preview = await setup.preview({ ...target(), path: link }, install);
  expect(preview.path).toBe(link);
  expect(preview.resolvedPath).toBe(path);
  await setup.apply(preview.id, "niri");
  expect((await NodeFSP.lstat(link)).isSymbolicLink()).toBe(true);
  expect(await NodeFSP.readFile(link, "utf8")).toBe(preview.after);
});
it("applies a config selected through a symlink to its directory", async () => {
  const alias = NodePath.join(directory, "config-directory");
  await NodeFSP.symlink(directory, alias);
  const selected = { ...target(), path: NodePath.join(alias, "config.kdl") };
  const preview = await setup.preview(selected, install);
  await setup.apply(preview.id, "niri");
  expect(await NodeFSP.readFile(path, "utf8")).toBe(preview.after);
  expect(tools.validateNiri).toHaveBeenCalledOnce();
});
it("does not apply invalid Niri configs", async () => {
  const preview = await setup.preview(target(), install);
  tools.validateNiri.mockRejectedValue(new Error("Invalid config"));
  await expect(setup.apply(preview.id, "niri")).rejects.toThrow("Invalid config");
  expect(await NodeFSP.readFile(path, "utf8")).toBe(preview.before);
  expect(await NodeFSP.readdir(directory)).toEqual(["config.kdl"]);
});
it.each(["preview", "apply"] as const)(
  "checks unchanged Hyprland .conf shortcuts for conflicts during %s",
  async (stage) => {
    const hypr = {
      ...target(),
      desktop: "hyprland" as const,
      path: NodePath.join(directory, "hyprland.conf"),
    };
    const before = `${captureConfigBinding("hyprland", appId, "Ctrl+Shift+2")}\n`;
    await NodeFSP.writeFile(hypr.path, before);
    const ownBinding = {
      modmask: 5,
      key: "2",
      dispatcher: "global",
      arg: `${appId}:capture-window`,
    };
    tools.hyprlandBindings.mockResolvedValue([ownBinding]);
    const unchanged = await setup.preview(hypr, install);
    expect(unchanged.after).toBe(before);
    expect(await setup.apply(unchanged.id, "hyprland")).toEqual({
      backupPath: null,
      warning: null,
    });

    const preview = stage === "apply" ? await setup.preview(hypr, install) : undefined;
    tools.hyprlandBindings.mockResolvedValue([
      ownBinding,
      { modmask: 5, key: "2", dispatcher: "exec", arg: "kitty" },
    ]);
    await expect(
      preview ? setup.apply(preview.id, "hyprland") : setup.preview(hypr, install),
    ).rejects.toThrow("already used");
    expect(await NodeFSP.readFile(hypr.path, "utf8")).toBe(before);
    expect((await NodeFSP.readdir(directory)).sort()).toEqual(["config.kdl", "hyprland.conf"]);
    expect(tools.reloadHyprland).not.toHaveBeenCalled();
  },
);
it("detects conflicts in included Niri configs without changing either file", async () => {
  await NodeFSP.appendFile(path, 'include "keys.kdl"\n');
  await NodeFSP.writeFile(NodePath.join(directory, "keys.kdl"), "binds { Shift+Ctrl+2 { quit; } }");
  await expect(setup.preview(target(), install)).rejects.toThrow("already used");
  expect((await NodeFSP.readdir(directory)).sort()).toEqual(["config.kdl", "keys.kdl"]);
});
it("previews and applies removal for Niri Mod and Hyprland variable or special-key bindings", async () => {
  const niriMod = captureConfigBinding("niri", appId, "Ctrl+Shift+2").replace(
    "Ctrl+Shift+2",
    "Mod+Shift+2",
  );
  await NodeFSP.writeFile(path, `binds {\n    Mod+Q { quit; }\n    ${niriMod}\n}\n`);
  const niriPreview = await setup.preview(target(), { operation: "remove", chooseFile: false });
  expect(niriPreview.shortcut).toBe("Mod+Shift+2");
  expect(niriPreview.after).toBe("binds {\n    Mod+Q { quit; }\n}\n");
  await setup.apply(niriPreview.id, "niri");
  expect(await NodeFSP.readFile(path, "utf8")).toBe(niriPreview.after);

  const hyprPath = NodePath.join(directory, "hyprland.conf");
  await NodeFSP.writeFile(
    hyprPath,
    `$mainMod = SUPER\nbind = $mainMod SHIFT, Print, global, ${appId}:capture-window\n`,
  );
  const hyprPreview = await setup.preview(
    { desktop: "hyprland", path: hyprPath, appId },
    { operation: "remove", chooseFile: false },
  );
  expect(hyprPreview.shortcut).toBe("$mainMod+SHIFT+Print");
  expect(hyprPreview.after).toBe("$mainMod = SUPER\n");
  await setup.apply(hyprPreview.id, "hyprland");
  expect(await NodeFSP.readFile(hyprPath, "utf8")).toBe("$mainMod = SUPER\n");
  expect(tools.hyprlandBindings).not.toHaveBeenCalled();
});
