import { describe, expect, it } from "vite-plus/test";
import {
  captureConfigBinding,
  editCaptureConfig,
  niriConfigConflict,
} from "./captureConfigEdit.ts";
import { readKdlNodes } from "./captureConfigKdl.ts";

const app = "com.t3tools.T3Code";
const binding = captureConfigBinding("niri", app, "Ctrl+Shift+2");

describe("Niri capture config edits", () => {
  it("inserts into the existing top-level binds, preserving unrelated text", () => {
    const before =
      '// My desktop\ninput { keyboard { xkb { layout "us"; }; }; }\nbinds {\n    Mod+Q { spawn "kitty"; } // keep me\n}\n';
    const result = editCaptureConfig(before, "niri", app, "install");
    expect(result.after).toBe(before.replace("\n}\n", `\n    ${binding}\n}\n`));
    expect(readKdlNodes(result.after).filter((node) => node.name === "binds")).toHaveLength(1);
  });
  it("ignores commented, nested, and string-valued binds and braces", () => {
    const before = `// binds { fake\n/* binds { /* nested */ } */\n/- binds { Ctrl+Shift+2 { quit; } }\nrecent-windows { binds { Alt+Tab { next-window; } }; }\nspawn-at-startup "echo" r#"binds { }"#\n"binds" {\n    Mod+Q { spawn "a } \\" b"; }\n}\n`;
    const valid = before.replace('"a } \\" b"', '"a } b"');
    const result = editCaptureConfig(valid, "niri", app, "install");
    expect(result.after).toContain(`    ${binding}\n}\n`);
    expect(result.after.startsWith(valid.slice(0, valid.indexOf('"binds" {')))).toBe(true);
  });
  it.each(["binds {}", "input { }\n"])("handles compact or absent binds: %s", (before) => {
    const result = editCaptureConfig(before, "niri", app, "install");
    const block = readKdlNodes(result.after).find((node) => node.name === "binds")!;
    expect(block.children.some((node) => node.name === "Ctrl+Shift+2")).toBe(true);
  });
  it("does not duplicate an existing binding, including a custom chord", () => {
    const before = `binds {\n    ${binding.replace("Ctrl+Shift+2", "Alt+Ctrl+Y")}\n}\n`;
    const result = editCaptureConfig(before, "niri", app, "install");
    expect(result.after).toBe(before);
    expect(result.shortcut).toBe("Ctrl+Alt+Y");
  });
  it("replaces and removes only this app's capture binding", () => {
    const other = captureConfigBinding("niri", "com.t3tools.Other", "Ctrl+Alt+4");
    const before = `binds {\n    ${binding}\n    ${other}\n}\n`;
    const result = editCaptureConfig(before, "niri", app, "install", "Ctrl+Alt+Y");
    expect(result.after).toContain(other);
    expect(result.after).not.toContain("Ctrl+Shift+2");
    expect(result.after).toContain("Ctrl+Alt+Y");
    const removed = editCaptureConfig(result.after, "niri", app, "remove");
    expect(removed.after).toBe(`binds {\n    ${other}\n}\n`);
  });
  it("refuses occupied keys regardless of modifier order, without removing them", () => {
    const before = "binds { Shift+Control+2 { quit; } }";
    expect(niriConfigConflict(before, app, "Ctrl+Shift+2")).toBe(true);
    expect(() => editCaptureConfig(before, "niri", app, "install")).toThrow("already used");
  });
  it("ignores slashdashed children blocks and inserts only into active binds", () => {
    const slashdashedOnly = "binds /- {\n    Ctrl+Shift+2 { quit; }\n}\n";
    expect(niriConfigConflict(slashdashedOnly, app, "Ctrl+Shift+2")).toBe(false);
    const appended = editCaptureConfig(slashdashedOnly, "niri", app, "install");
    expect(appended.after).toBe(`${slashdashedOnly}\nbinds {\n    ${binding}\n}\n`);
    expect(editCaptureConfig(appended.after, "niri", app, "install").after).toBe(appended.after);
    const nodes = readKdlNodes(appended.after).filter((node) => node.name === "binds");
    expect(nodes).toHaveLength(2);
    expect(nodes[0]!.children).toEqual([]);
    expect(nodes[0]!.close).toBeUndefined();
    expect(nodes[1]!.children.map((node) => node.name)).toEqual(["Ctrl+Shift+2"]);

    const leadingSlashdash =
      "binds /- {\n    Ctrl+Shift+2 { quit; }\n} {\n    Mod+Q { quit; }\n}\n";
    expect(niriConfigConflict(leadingSlashdash, app, "Ctrl+Shift+2")).toBe(false);
    const inActive = editCaptureConfig(leadingSlashdash, "niri", app, "install");
    expect(inActive.after).toBe(
      `binds /- {\n    Ctrl+Shift+2 { quit; }\n} {\n    Mod+Q { quit; }\n    ${binding}\n}\n`,
    );

    const trailingSlashdash =
      "binds {\n    Mod+Q { quit; }\n} /- {\n    Ctrl+Shift+2 { quit; }\n}\n";
    expect(niriConfigConflict(trailingSlashdash, app, "Ctrl+Shift+2")).toBe(false);
    const beforeTrailing = editCaptureConfig(trailingSlashdash, "niri", app, "install");
    expect(beforeTrailing.after).toBe(
      `binds {\n    Mod+Q { quit; }\n    ${binding}\n} /- {\n    Ctrl+Shift+2 { quit; }\n}\n`,
    );
  });
  it("supports multiple top-level binds blocks for install, conflict detection, and removal", () => {
    const multi = 'binds {\n    Mod+Q { quit; }\n}\n\nbinds {\n    Mod+T { spawn "kitty"; }\n}\n';
    const installed = editCaptureConfig(multi, "niri", app, "install");
    expect(installed.after).toBe(
      `binds {\n    Mod+Q { quit; }\n}\n\nbinds {\n    Mod+T { spawn "kitty"; }\n    ${binding}\n}\n`,
    );

    const inFirst = `binds {\n    ${binding}\n}\n\nbinds {\n    Mod+T { spawn "kitty"; }\n}\n`;
    expect(editCaptureConfig(inFirst, "niri", app, "install").after).toBe(inFirst);
    const rebound = editCaptureConfig(inFirst, "niri", app, "install", "Ctrl+Alt+Y");
    expect(rebound.after).toBe(
      `binds {\n}\n\nbinds {\n    Mod+T { spawn "kitty"; }\n    ${captureConfigBinding("niri", app, "Ctrl+Alt+Y")}\n}\n`,
    );

    const duplicated = `binds {\n    ${binding}\n}\n\nbinds {\n    Mod+T { spawn "kitty"; }\n    ${binding}\n}\n`;
    expect(editCaptureConfig(duplicated, "niri", app, "install").after).toBe(
      `binds {\n}\n\nbinds {\n    Mod+T { spawn "kitty"; }\n    ${binding}\n}\n`,
    );
    expect(editCaptureConfig(duplicated, "niri", app, "remove").after).toBe(
      'binds {\n}\n\nbinds {\n    Mod+T { spawn "kitty"; }\n}\n',
    );

    const conflictInFirst =
      'binds {\n    Shift+Control+2 { quit; }\n}\n\nbinds {\n    Mod+T { spawn "kitty"; }\n}\n';
    expect(niriConfigConflict(conflictInFirst, app, "Ctrl+Shift+2")).toBe(true);
    expect(() => editCaptureConfig(conflictInFirst, "niri", app, "install")).toThrow(
      "already used",
    );

    const conflictWithOwn = `binds {\n    ${binding}\n}\n\nbinds {\n    Shift+Control+2 { quit; }\n}\n`;
    expect(() => editCaptureConfig(conflictWithOwn, "niri", app, "install")).toThrow(
      "already used",
    );

    const activeThenSlashdashed =
      "binds {\n    Mod+Q { quit; }\n}\nbinds /- {\n    Ctrl+Shift+2 { quit; }\n}\n";
    expect(editCaptureConfig(activeThenSlashdashed, "niri", app, "install").after).toBe(
      `binds {\n    Mod+Q { quit; }\n    ${binding}\n}\nbinds /- {\n    Ctrl+Shift+2 { quit; }\n}\n`,
    );
  });
  it.each([
    "binds {",
    "binds /- {",
    "binds { Mod+Q { quit; } } { Mod+T { quit; } }",
    'binds "unexpected" {}',
  ])("fails safely for malformed structure: %s", (source) => {
    expect(() => editCaptureConfig(source, "niri", app, "install")).toThrow();
  });
});

describe("Hyprland capture config edits", () => {
  it.each(["hyprland", "hyprland-lua"] as const)(
    "is idempotent and reversible for %s",
    (format) => {
      const before =
        format === "hyprland"
          ? "# Keep my preferences\n$mainMod = SUPER\n"
          : "-- Keep my preferences\nhl.config({ general = { border_size = 2 } })\n";
      const added = editCaptureConfig(before, format, app, "install");
      expect(added.after.startsWith(before)).toBe(true);
      expect(editCaptureConfig(added.after, format, app, "install").after).toBe(added.after);
      const changed = editCaptureConfig(added.after, format, app, "install", "Ctrl+Alt+Y");
      expect(changed.after).not.toContain(captureConfigBinding(format, app, "Ctrl+Shift+2"));
      expect(changed.after).toContain(captureConfigBinding(format, app, "Ctrl+Alt+Y"));
      expect(editCaptureConfig(changed.after, format, app, "remove").after.trim()).toBe(
        before.trim(),
      );
    },
  );
  it.each([
    ["hyprland", "bind = SHIFT CTRL, 2, exec, kitty\n"],
    ["hyprland-lua", 'hl.bind("SHIFT + CTRL + 2", hl.dsp.exec_cmd("kitty"))\n'],
  ] as const)("does not steal an existing %s shortcut", (format, source) => {
    expect(() => editCaptureConfig(source, format, app, "install")).toThrow("already used");
  });
  it("recognizes a described binding as this app's capture binding", () => {
    const source = `bindd = CTRL SHIFT, 2, Capture window, global, ${app}:capture-window\n`;
    expect(editCaptureConfig(source, "hyprland", app, "install").after).toBe(source);
    expect(editCaptureConfig(source, "hyprland", app, "remove").after).toBe("");
  });
  it.each(["return {}"])("does not guess how to edit complex Lua", (source) => {
    expect(() => editCaptureConfig(source, "hyprland-lua", app, "install")).toThrow("manual edit");
  });
  it.each(['Ctrl+"\nexec'])("rejects unsafe or ambiguous keys: %s", (keys) => {
    expect(() => editCaptureConfig("", "hyprland", app, "install", keys)).toThrow();
  });
});
