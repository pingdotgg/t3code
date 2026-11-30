import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  detectLinuxFileManager,
  fileManagerFromSetting,
  hyprlandFileManager,
  hyprlandTerminal,
  readHyprlandConfig,
  splitCommandLine,
  terminalLaunchArgv,
  unwrapLaunchCommand,
} from "./fileManagerDetection.ts";

// PATH stubs are POSIX scripts, and Windows lookups need PATHEXT suffixes.
const windowsHost = HostProcess.Platform.defaultValue() === "win32";

const writeFiles = Effect.fn(function* (root: string, files: Record<string, string>) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(root, ...relative.split("/"));
    yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
    yield* fileSystem.writeFileString(file, content);
  }
});

const hyprlandIn = Effect.fn(function* (files: Record<string, string>) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-hypr-" });
  yield* writeFiles(home, files);
  return yield* readHyprlandConfig(path.join(home, ".config", "hypr"), home);
});

it.effect("resolves an Omarchy $fileManager bind through sourced files and uwsm wrappers", () =>
  Effect.gen(function* () {
    const config = yield* hyprlandIn({
      ".config/hypr/hyprland.conf": [
        "source = ~/.local/share/omarchy/default/hypr/*.conf",
        "source = ~/.config/hypr/bindings.conf # user binds",
      ].join("\n"),
      ".local/share/omarchy/default/hypr/bindings.conf":
        "bindd = SUPER SHIFT, F, File manager, exec, uwsm-app -- nautilus --new-window\n",
      ".config/hypr/bindings.conf": [
        "$terminal = uwsm app -- alacritty",
        "$fileManager = uwsm app -- flea",
        "unbind = SUPER SHIFT, F",
        "bind = SUPER SHIFT, F, exec, $fileManager",
      ].join("\n"),
    });

    assert.ok(config);
    assert.deepEqual(hyprlandFileManager(config), {
      name: "flea",
      source: "compositor",
      argv: ["flea"],
      terminal: false,
    });
    assert.deepEqual(hyprlandTerminal(config), ["alacritty"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("falls back to a $fileManager variable no bind describes", () =>
  Effect.gen(function* () {
    const config = yield* hyprlandIn({
      ".config/hypr/hyprland.conf": "source = ./vars.conf\nbind = SUPER, E, exec, $browser\n",
      ".config/hypr/vars.conf": "$browser = firefox\n$file_manager = uwsm app -- thunar\n",
    });
    assert.ok(config);
    assert.deepEqual(hyprlandFileManager(config)?.argv, ["thunar"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("reads the file manager Omarchy's Lua binds launch after an unbind", () =>
  Effect.gen(function* () {
    const config = yield* hyprlandIn({
      ".config/hypr/bindings.lua": [
        `o.bind("SUPER + SHIFT + F", "File manager", { launch = "uwsm-app -- nautilus --new-window" })`,
        `hl.unbind("SUPER + SHIFT + F")`,
        `o.bind("SUPER + SHIFT + F", "File manager", { launch = 'flea --gui' })`,
        `o.bind("SUPER + ALT + SHIFT + F", "File manager (cwd)", { launch = 'flea --gui "$(omarchy-cmd-terminal-cwd)"' })`,
      ].join("\n"),
    });
    assert.ok(config);
    assert.deepEqual(hyprlandFileManager(config)?.argv, ["flea", "--gui"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("unbinds keys spelled through a modifier variable", () =>
  Effect.gen(function* () {
    const config = yield* hyprlandIn({
      ".config/hypr/hyprland.conf": [
        "$mainMod = SUPER",
        "bindd = $mainMod SHIFT, F, File manager, exec, nautilus",
        "unbind = SUPER SHIFT, F",
        "bindd = SUPER SHIFT, F, File manager, exec, flea",
      ].join("\n"),
    });
    assert.ok(config);
    assert.deepEqual(hyprlandFileManager(config)?.argv, ["flea"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("ignores commented-out Lua binds and unbinds", () =>
  Effect.gen(function* () {
    const config = yield* hyprlandIn({
      ".config/hypr/bindings.lua": [
        `-- o.bind("SUPER + SHIFT + F", "File manager", { launch = "thunar" })`,
        `--[[ o.bind("SUPER + SHIFT + F", "File manager", { launch = "dolphin" }) ]]`,
        `o.bind("SUPER + SHIFT + F", "File manager", { launch = "uwsm-app -- flea --gui" }) -- mine`,
        `-- hl.unbind("SUPER + SHIFT + F")`,
      ].join("\n"),
    });
    assert.ok(config);
    assert.deepEqual(hyprlandFileManager(config)?.argv, ["flea", "--gui"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("never takes a bare terminal from a file manager bind", () =>
  Effect.gen(function* () {
    const config = yield* hyprlandIn({
      ".config/hypr/hyprland.conf": [
        "$fileManager = uwsm app -- foot",
        "bind = SUPER, F, exec, $fileManager",
        "bindd = SUPER SHIFT, F, File manager, exec, $terminal -e yazi",
        "$terminal = ghostty",
      ].join("\n"),
    });
    assert.ok(config);
    assert.deepEqual(hyprlandFileManager(config), {
      name: "yazi",
      source: "compositor",
      argv: ["yazi"],
      terminal: true,
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it("unwraps launchers and terminals, and refuses bare terminals", () => {
  assert.deepEqual(unwrapLaunchCommand(["uwsm", "app", "--", "nautilus", "-w"]), {
    argv: ["nautilus", "-w"],
    terminal: false,
  });
  assert.deepEqual(unwrapLaunchCommand(["foot", "yazi"]), { argv: ["yazi"], terminal: true });
  assert.deepEqual(unwrapLaunchCommand(["xdg-terminal-exec", "lf"]), {
    argv: ["lf"],
    terminal: true,
  });
  assert.deepEqual(unwrapLaunchCommand(["ranger"]), { argv: ["ranger"], terminal: true });
  for (const terminal of ["foot", "kitty", "alacritty", "ghostty", "wezterm", "konsole", "xterm"]) {
    assert.equal(unwrapLaunchCommand([terminal]), undefined, terminal);
    assert.equal(unwrapLaunchCommand(["uwsm-app", "--", terminal]), undefined, terminal);
  }
});

it("runs a terminal file manager inside the terminal with the folder as one argument", () => {
  const folder = "/home/t3/Synced Folder/Проект ü";
  assert.deepEqual(terminalLaunchArgv(["alacritty"], ["yazi", folder]), [
    "alacritty",
    "-e",
    "yazi",
    folder,
  ]);
  assert.deepEqual(terminalLaunchArgv(["xdg-terminal-exec"], ["yazi", folder]), [
    "xdg-terminal-exec",
    "yazi",
    folder,
  ]);
  assert.deepEqual(terminalLaunchArgv(["wezterm"], ["nnn", folder]), [
    "wezterm",
    "start",
    "--",
    "nnn",
    folder,
  ]);
});

it("splits commands like a shell, and refuses ones that need a shell", () => {
  assert.deepEqual(splitCommandLine(`flea --gui "a b" 'c d' e\\ f`), [
    "flea",
    "--gui",
    "a b",
    "c d",
    "e f",
  ]);
  assert.deepEqual(splitCommandLine(String.raw`"/opt/FM\Tools/flea" "a\"b" --gui`), [
    String.raw`/opt/FM\Tools/flea`,
    'a"b',
    "--gui",
  ]);
  assert.equal(splitCommandLine("flea $(pwd)"), undefined);
  assert.equal(splitCommandLine("flea | tee"), undefined);
  assert.deepEqual(
    splitCommandLine(`"C:\\Program Files\\One Commander\\OneCommander.exe" --new`, {
      backslashEscapes: false,
    }),
    ["C:\\Program Files\\One Commander\\OneCommander.exe", "--new"],
  );
});

it("reads the explicit setting, terminal flag included", () => {
  assert.deepEqual(
    fileManagerFromSetting({ command: "flea --gui", runsInTerminal: false }, "linux"),
    {
      name: "flea",
      source: "setting",
      argv: ["flea", "--gui"],
      terminal: false,
    },
  );
  assert.equal(
    fileManagerFromSetting({ command: "my-tui", runsInTerminal: true }, "darwin")?.terminal,
    true,
  );
  for (const command of ["kitty", "uwsm app -- foot", "/"]) {
    assert.equal(fileManagerFromSetting({ command, runsInTerminal: false }, "linux"), undefined);
  }
  assert.deepEqual(
    fileManagerFromSetting({ command: "foot -e yazi", runsInTerminal: false }, "linux"),
    {
      name: "yazi",
      source: "setting",
      argv: ["yazi"],
      terminal: true,
    },
  );
  assert.equal(
    fileManagerFromSetting({ command: `"C:\\Tools\\Files.exe"`, runsInTerminal: false }, "win32")
      ?.name,
    "Files",
  );
});

it.effect.skipIf(windowsHost)(
  "passes over a terminal emulator default handler to a file manager on PATH",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-xdg-" });
      const bin = path.join(home, "bin");
      yield* writeFiles(home, {
        ".local/share/applications/foot.desktop":
          "[Desktop Entry]\nName=Foot\nExec=foot\nCategories=System;TerminalEmulator;\n",
        ".local/share/applications/yazi.desktop":
          "[Desktop Entry]\nName=Yazi\nExec=yazi %u\nTerminal=true\n",
        "bin/xdg-open": "#!/bin/sh\n",
        "bin/thunar": "#!/bin/sh\n",
      });
      for (const name of ["xdg-open", "thunar"])
        yield* fileSystem.chmod(path.join(bin, name), 0o755);
      const env = {
        PATH: bin,
        XDG_DATA_HOME: path.join(home, ".local", "share"),
        XDG_DATA_DIRS: path.join(home, "none"),
        XDG_CONFIG_HOME: path.join(home, ".config"),
      };

      assert.deepEqual(
        yield* detectLinuxFileManager({ env, home, directoryHandler: "foot.desktop" }),
        { name: "thunar", source: "fallback", argv: ["thunar"], terminal: false },
      );
      assert.deepEqual(
        yield* detectLinuxFileManager({ env, home, directoryHandler: "yazi.desktop" }),
        { name: "Yazi", source: "os-default", argv: ["yazi"], terminal: true },
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
