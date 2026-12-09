import { describe, expect, it } from "@effect/vitest";

import {
  decide,
  normalizeExecutableBaseName,
  normalizeProcessName,
  normalizeShortcut,
  type DecideInput,
  type Decision,
  type DesktopLevel,
} from "./classify.ts";

const ALLOWLIST = ["notepad", "Code.exe"];
const SENSITIVE = ["1Password.exe", "keepassxc"];

const base = (overrides: Partial<DecideInput>): DecideInput => ({
  tool: "Click",
  args: {},
  target: { processName: "notepad.exe" },
  level: "read",
  allowlist: ALLOWLIST,
  sensitiveApps: SENSITIVE,
  screenshotConsent: true,
  ...overrides,
});

describe("vanator/policy/classify", () => {
  describe("tool and mode classification across levels", () => {
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly input: DecideInput;
      readonly expected: Pick<Decision, "kind" | "class"> & { readonly floorRule?: string };
    }> = [
      {
        name: "observe Snapshot without vision is allowed at read without screenshot consent",
        input: base({
          tool: "Snapshot",
          args: { use_vision: false },
          level: "read",
          screenshotConsent: false,
        }),
        expected: { kind: "allow", class: "observe" },
      },
      {
        name: "observe DisplayInventory is allowed at read",
        input: base({ tool: "DisplayInventory", level: "read", target: undefined }),
        expected: { kind: "allow", class: "observe" },
      },
      {
        name: "observe ControlStatus is allowed at read",
        input: base({ tool: "ControlStatus", level: "read", target: undefined }),
        expected: { kind: "allow", class: "observe" },
      },
      {
        name: "observe Wait is allowed at read",
        input: base({ tool: "Wait", level: "read", target: undefined }),
        expected: { kind: "allow", class: "observe" },
      },
      {
        name: "observe WaitFor is allowed at read",
        input: base({ tool: "WaitFor", level: "read", target: undefined }),
        expected: { kind: "allow", class: "observe" },
      },
      {
        name: "Screenshot asks without screenshotConsent even at full",
        input: base({ tool: "Screenshot", level: "full", screenshotConsent: false }),
        expected: { kind: "ask", class: "observe" },
      },
      {
        name: "Screenshot is allowed at read with screenshotConsent",
        input: base({ tool: "Screenshot", level: "read", screenshotConsent: true }),
        expected: { kind: "allow", class: "observe" },
      },
      {
        name: "Snapshot(use_vision=true) asks without screenshotConsent even at full",
        input: base({
          tool: "Snapshot",
          args: { use_vision: true },
          level: "full",
          screenshotConsent: false,
        }),
        expected: { kind: "ask", class: "observe" },
      },
      {
        name: "Snapshot(use_vision=true) is allowed at read with screenshotConsent",
        input: base({
          tool: "Snapshot",
          args: { use_vision: true },
          level: "read",
          screenshotConsent: true,
        }),
        expected: { kind: "allow", class: "observe" },
      },
      {
        name: "act Click asks at read",
        input: base({ tool: "Click", level: "read" }),
        expected: { kind: "ask", class: "act" },
      },
      {
        name: "act Type is allowed at write for allowlisted app (case-insensitive without .exe)",
        input: base({
          tool: "Type",
          args: { text: "hello" },
          target: { processName: "CODE.EXE" },
          level: "write",
        }),
        expected: { kind: "allow", class: "act" },
      },
      {
        name: "act Scroll asks at write for non-allowlisted app",
        input: base({ tool: "Scroll", target: { processName: "chrome.exe" }, level: "write" }),
        expected: { kind: "ask", class: "act" },
      },
      {
        name: "act Move is allowed at full for non-allowlisted app",
        input: base({ tool: "Move", target: { processName: "chrome.exe" }, level: "full" }),
        expected: { kind: "allow", class: "act" },
      },
      {
        name: "act MultiSelect is allowed at write for allowlisted app",
        input: base({ tool: "MultiSelect", level: "write" }),
        expected: { kind: "allow", class: "act" },
      },
      {
        name: "act MultiEdit is allowed at write for allowlisted app",
        input: base({ tool: "MultiEdit", level: "write" }),
        expected: { kind: "allow", class: "act" },
      },
      {
        name: "act benign Shortcut is allowed at write for allowlisted app",
        input: base({ tool: "Shortcut", args: { shortcut: ["ctrl", "c"] }, level: "write" }),
        expected: { kind: "allow", class: "act" },
      },
      {
        name: "act Clipboard(mode=set) is allowed at write for allowlisted app",
        input: base({ tool: "Clipboard", args: { mode: "set", text: "abc" }, level: "write" }),
        expected: { kind: "allow", class: "act" },
      },
      {
        name: "launch App(mode=switch) asks at write even for allowlisted app",
        input: base({ tool: "App", args: { mode: "switch", name: "notepad" }, level: "write" }),
        expected: { kind: "ask", class: "launch" },
      },
      {
        name: "launch App(mode=resize) is allowed at execute for allowlisted app",
        input: base({ tool: "App", args: { mode: "resize", name: "notepad" }, level: "execute" }),
        expected: { kind: "allow", class: "launch" },
      },
      {
        name: "launch App(mode=launch) asks at execute for non-allowlisted app",
        input: base({
          tool: "App",
          args: { mode: "launch", name: "calc" },
          target: { processName: "calc.exe" },
          level: "execute",
        }),
        expected: { kind: "ask", class: "launch" },
      },
      {
        name: "launch App(mode=launch) is allowed at full for non-allowlisted app",
        input: base({
          tool: "App",
          args: { mode: "launch", name: "calc" },
          target: { processName: "calc.exe" },
          level: "full",
        }),
        expected: { kind: "allow", class: "launch" },
      },
      {
        name: "unknown tool asks even at full",
        input: base({ tool: "SomeFutureTool", level: "full" }),
        expected: { kind: "ask", class: "unknown" },
      },
      {
        name: "Clipboard with unknown mode asks even at full",
        input: base({ tool: "Clipboard", args: { mode: "clear" }, level: "full" }),
        expected: { kind: "ask", class: "unknown" },
      },
      {
        name: "App with unknown mode asks even at full",
        input: base({ tool: "App", args: { mode: "kill" }, level: "full" }),
        expected: { kind: "ask", class: "unknown" },
      },
    ];

    it.each(cases)("$name", ({ input, expected }) => {
      const result = decide(input);
      expect(result.kind).toBe(expected.kind);
      expect(result.class).toBe(expected.class);
      if (expected.floorRule !== undefined) {
        expect(result.floorRule).toBe(expected.floorRule);
      }
    });
  });

  describe("excluded tools are refused at every level", () => {
    const excludedTools = ["PowerShell", "Process", "FileSystem", "Registry", "Scrape"] as const;
    const levels: ReadonlyArray<DesktopLevel> = ["read", "write", "execute", "full"];

    it.each(excludedTools.flatMap((tool) => levels.map((level) => ({ tool, level }))))(
      "refuses $tool at level $level",
      ({ tool, level }) => {
        const result = decide(base({ tool, level }));
        expect(result.kind).toBe("refuse");
        expect(result.class).toBe("excluded");
      },
    );

    it("refuses excluded tools regardless of case", () => {
      expect(decide(base({ tool: "powershell", level: "full" })).kind).toBe("refuse");
    });

    it("classifies known tools regardless of case", () => {
      expect(decide(base({ tool: "click", level: "full" }))).toMatchObject({
        kind: "allow",
        class: "act",
      });
      expect(
        decide(base({ tool: "clipboard", args: { mode: "get" }, level: "full" })).floorRule,
      ).toBe("clipboard_read");
    });
  });

  describe("Windows-MCP string flags and file output", () => {
    it.each(["true", "True", "1", "yes"])(
      "Snapshot(use_vision=%j) still needs screenshot consent",
      (useVision) => {
        const result = decide(
          base({
            tool: "Snapshot",
            args: { use_vision: useVision },
            level: "full",
            screenshotConsent: false,
          }),
        );
        expect(result.kind).toBe("ask");
        expect(result.floorRule).toBe("screenshot_consent");
      },
    );

    it.each(["false", "0", ""])("Snapshot(use_vision=%j) needs no consent", (useVision) => {
      const result = decide(
        base({
          tool: "Snapshot",
          args: { use_vision: useVision },
          level: "read",
          screenshotConsent: false,
        }),
      );
      expect(result.kind).toBe("allow");
    });

    it.each(["Snapshot", "Screenshot"])("%s with save_path asks at full", (tool) => {
      const result = decide(
        base({ tool, args: { save_path: "C:\\out.png" }, level: "full", screenshotConsent: true }),
      );
      expect(result.kind).toBe("ask");
      expect(result.floorRule).toBe("save_to_file");
    });
  });

  describe("always-confirm floor rules (rules 1-9) at full level", () => {
    it("rule 1: target.isPassword === true asks at full", () => {
      const result = decide(
        base({
          tool: "Type",
          args: { text: "secret" },
          target: { processName: "notepad.exe", isPassword: true },
          level: "full",
        }),
      );
      expect(result.kind).toBe("ask");
      expect(result.floorRule).toBe("password_field");
    });

    const sensitiveWordings: ReadonlyArray<{
      readonly label: string;
      readonly target: NonNullable<DecideInput["target"]>;
    }> = [
      {
        label: "elementName Send",
        target: { processName: "notepad", elementName: "Send message" },
      },
      { label: "elementName Submit", target: { processName: "notepad", elementName: "SUBMIT" } },
      { label: "elementName Pay", target: { processName: "notepad", elementName: "Pay $20" } },
      {
        label: "windowTitle Checkout",
        target: { processName: "notepad", windowTitle: "Checkout - Cart" },
      },
      { label: "elementName Buy", target: { processName: "notepad", elementName: "Buy now" } },
      {
        label: "elementName Purchase",
        target: { processName: "notepad", elementName: "Confirm Purchase" },
      },
      {
        label: "elementName Place order",
        target: { processName: "notepad", elementName: "Place   Order" },
      },
      {
        label: "elementName Install",
        target: { processName: "notepad", elementName: "Install update" },
      },
      { label: "Arabic إرسال", target: { processName: "notepad", elementName: "إرسال" } },
      { label: "Arabic ادفع", target: { processName: "notepad", elementName: "ادفع الآن" } },
      { label: "Arabic شراء", target: { processName: "notepad", windowTitle: "تأكيد الشراء" } },
      { label: "Arabic تثبيت", target: { processName: "notepad", elementName: "تثبيت التطبيق" } },
      { label: "inflected Sending", target: { processName: "notepad", elementName: "Sending…" } },
      { label: "Payment", target: { processName: "notepad", windowTitle: "Payment details" } },
      { label: "Installer", target: { processName: "notepad", windowTitle: "App Installer" } },
      { label: "Check out", target: { processName: "notepad", elementName: "Check out" } },
    ];

    it.each(sensitiveWordings)("rule 2: $label asks at full", ({ target }) => {
      const result = decide(base({ tool: "Click", target, level: "full" }));
      expect(result.kind).toBe("ask");
      expect(result.floorRule).toBe("sensitive_action_wording");
    });

    it("rule 2: does not false-positive on unrelated substrings like Display", () => {
      const result = decide(
        base({
          tool: "Click",
          target: { processName: "notepad", elementName: "Display options" },
          level: "full",
        }),
      );
      expect(result.kind).toBe("allow");
    });

    const destructiveShortcuts: ReadonlyArray<unknown> = [
      "alt+f4",
      "F4 + ALT",
      ["Alt", "F4"],
      "shift+delete",
      "DEL + SHIFT",
      ["shift", "del"],
      "ctrl+shift+delete",
      "Delete + Ctrl + Shift",
      ["Control", "Shift", "Del"],
    ];

    it.each(destructiveShortcuts)("rule 3: destructive shortcut %j asks at full", (shortcut) => {
      const result = decide(base({ tool: "Shortcut", args: { shortcut }, level: "full" }));
      expect(result.kind).toBe("ask");
      expect(result.floorRule).toBe("destructive_shortcut");
    });

    const osLauncherShortcuts: ReadonlyArray<unknown> = [
      "win+r",
      "R + Win",
      ["Windows", "x"],
      "win+s",
      "esc+shift+ctrl",
      ["Ctrl", "Shift", "Escape"],
      "tab + alt",
    ];

    it.each(osLauncherShortcuts)(
      "rule 4: OS launcher/focus-escape shortcut %j asks at full",
      (shortcut) => {
        const result = decide(base({ tool: "Shortcut", args: { shortcut }, level: "full" }));
        expect(result.kind).toBe("ask");
        expect(result.floorRule).toBe("os_launcher_shortcut");
      },
    );

    it("rule 5: Clipboard(mode=get) asks at full", () => {
      const result = decide(base({ tool: "Clipboard", args: { mode: "get" }, level: "full" }));
      expect(result.kind).toBe("ask");
      expect(result.class).toBe("floor-only");
      expect(result.floorRule).toBe("clipboard_read");
    });

    it("rule 6: App(mode=launch_executable) asks for non-shell executable at full", () => {
      const result = decide(
        base({
          tool: "App",
          args: {
            mode: "launch_executable",
            executable: "C:\\Program Files\\Notepad++\\notepad++.exe",
          },
          level: "full",
        }),
      );
      expect(result.kind).toBe("ask");
      expect(result.class).toBe("floor-only");
      expect(result.floorRule).toBe("launch_executable");
    });

    const refusedExecutables = [
      "cmd",
      "C:\\Windows\\System32\\CMD.EXE",
      "powershell.exe",
      "pwsh",
      "wscript.exe",
      "cscript.exe",
      "mshta.exe",
      "C:/Python314/python.exe",
      "pythonw.exe",
      "py.exe",
      "node.exe",
      "/usr/bin/bash",
      "wsl.exe",
      "python3.exe",
      "C:\\Python\\python3.14.exe",
      "pythonw3.14.exe",
      "powershell_ise.exe",
      "wt.exe",
      "C:\\scripts\\run.bat",
      "setup.CMD",
      "payload.ps1",
      "macro.vbs",
      "page.hta",
      "C:\\Windows\\System32\\cmd.exe.",
      "powershell.exe . ",
      "C:cmd.exe",
      "E:python.exe",
      "C:\\Windows\\pyw.exe",
      "C:\\Python314\\python3.14t.exe",
      "C:\\Program Files\\Git\\git-bash.exe",
      "C:\\Program Files\\Git\\usr\\bin\\sh.exe",
      "ubuntu.exe",
      "ubuntu2204.exe",
      "kali.exe",
    ] as const;

    const refusedLaunchNames = [
      "cmd",
      "Command Prompt",
      "Windows PowerShell",
      "Windows PowerShell ISE",
      "Terminal",
      "Windows Terminal",
      "Python 3.14",
      "Python 3.14 (64-bit)",
      "IDLE (Python 3.14 64-bit)",
      "Node.js command prompt",
      "Ubuntu",
      "Ubuntu 22.04 LTS",
      "Git Bash",
      "Developer Command Prompt for VS 2022",
    ] as const;

    const askedLaunchNames = [
      "Terminal Server Client",
      "Node-RED",
      "Python Docs",
      "Python 3.14 Manuals (64-bit)",
    ] as const;

    it.each(askedLaunchNames)(
      "rule 6: App(mode=launch, name=%j) that only mentions a shell asks at full",
      (name) => {
        const result = decide(
          base({
            tool: "App",
            args: { mode: "launch", name },
            target: { processName: "explorer" },
            level: "full",
          }),
        );
        expect(result.kind).toBe("ask");
        expect(result.floorRule).toBe("shell_like_app");
      },
    );

    it.each(["switch", "resize"])(
      "rule 6: App(mode=%s) on a shell-named window is not refused",
      (mode) => {
        const result = decide(
          base({
            tool: "App",
            args: { mode, name: "index.js" },
            target: { processName: "code" },
            level: "full",
          }),
        );
        expect(result.kind).toBe("allow");
      },
    );

    it("rule 6: App with no mode defaults to launch, as in Windows-MCP", () => {
      const result = decide(
        base({
          tool: "App",
          args: { name: "cmd" },
          target: { processName: "explorer" },
          level: "full",
        }),
      );
      expect(result.kind).toBe("refuse");
    });

    it.each(refusedLaunchNames)("rule 6: App(mode=launch, name=%j) is refused at full", (name) => {
      const result = decide(
        base({
          tool: "App",
          args: { mode: "launch", name },
          target: { processName: "explorer" },
          level: "full",
        }),
      );
      expect(result.kind).toBe("refuse");
      expect(result.floorRule).toBe("shell_or_interpreter");
    });

    it("rule 6: App(mode=launch) of an ordinary app is not refused", () => {
      const result = decide(
        base({
          tool: "App",
          args: { mode: "launch", name: "Notepad" },
          target: { processName: "notepad" },
          level: "full",
        }),
      );
      expect(result.kind).toBe("allow");
    });

    it.each(refusedExecutables)(
      "rule 6: App(mode=launch_executable) refuses shell/interpreter %s without asking",
      (executable) => {
        const result = decide(
          base({ tool: "App", args: { mode: "launch_executable", executable }, level: "full" }),
        );
        expect(result.kind).toBe("refuse");
        expect(result.class).toBe("floor-only");
        expect(result.floorRule).toBe("shell_or_interpreter");
      },
    );

    it("rule 7: target.processName on sensitiveApps list asks at full", () => {
      const result = decide(
        base({ tool: "Click", target: { processName: "1password" }, level: "full" }),
      );
      expect(result.kind).toBe("ask");
      expect(result.floorRule).toBe("sensitive_app");
    });

    const adminApps = ["regedit.exe", "MMC", "SystemSettings.exe"] as const;

    it.each(adminApps)("rule 8: target %s asks at full", (processName) => {
      const result = decide(base({ tool: "Click", target: { processName }, level: "full" }));
      expect(result.kind).toBe("ask");
      expect(result.floorRule).toBe("system_admin_app");
    });

    it.each(adminApps)("rule 8: launch name %s asks at full", (name) => {
      const result = decide(
        base({
          tool: "App",
          args: { mode: "launch", name },
          target: { processName: "explorer" },
          level: "full",
        }),
      );
      expect(result.kind).toBe("ask");
      expect(result.floorRule).toBe("system_admin_app");
    });

    it.each([
      ["host process", { processName: "C:\\Apps\\T3 Code (Beta).exe" }],
      ["browser tab", { processName: "chrome.exe", windowTitle: "My thread - T3 Code - Chrome" }],
    ])("acting on T3 Code's own window (%s) asks at full", (_label, target) => {
      const result = decide(
        base({ tool: "Click", target, level: "full", hostApps: ["C:\\Apps\\T3 Code (Beta).exe"] }),
      );
      expect(result.kind).toBe("ask");
      expect(result.floorRule).toBe("host_app");
    });

    it("observing T3 Code's own window stays allowed", () => {
      const result = decide(
        base({ tool: "Snapshot", target: { processName: "chrome", windowTitle: "T3 Code" } }),
      );
      expect(result.kind).toBe("allow");
    });

    it.each<DesktopLevel>(["write", "execute", "full"])(
      "rule 9: act call with missing target.processName asks at %s",
      (level) => {
        const result = decide(base({ tool: "Click", target: undefined, level }));
        expect(result.kind).toBe("ask");
        expect(result.floorRule).toBe("unknown_target");
      },
    );

    it.each<DesktopLevel>(["write", "execute", "full"])(
      "rule 9: launch call with missing target.processName asks at %s",
      (level) => {
        const result = decide(
          base({ tool: "App", args: { mode: "launch", name: "notepad" }, target: {}, level }),
        );
        expect(result.kind).toBe("ask");
        expect(result.floorRule).toBe("unknown_target");
      },
    );

    it.each([
      { name: "My Shortcut", processName: "cmd.exe" },
      { name: "Friendly Helper", processName: "powershell.exe" },
      { name: "Python Docs", processName: "python3.14.exe" },
      { name: "Daily Runner", processName: "run.bat" },
      { name: "Launcher", processName: "wt.exe" },
    ])(
      "rule 6: App(mode=launch) named $name resolved to shell/interpreter $processName is refused even at full",
      ({ name, processName }) => {
        const result = decide(
          base({
            tool: "App",
            args: { mode: "launch", name },
            target: { processName },
            level: "full",
            allowlist: [processName, name],
          }),
        );
        expect(result.kind).toBe("refuse");
        expect(result.floorRule).toBe("shell_or_interpreter");
      },
    );
    it("files_trash outside workspace always asks even at full", () => {
      const result = decide(
        base({
          tool: "files_trash",
          args: { paths: ["C:\\temp\\outside.txt"] },
          level: "full",
        }),
      );
      expect(result.kind).toBe("ask");
      expect(result.class).toBe("floor-only");
      expect(result.floorRule).toBe("files_trash_outside_workspace");
    });
  });

  describe("normalization helpers", () => {
    it("normalizes process names and executable base names", () => {
      expect(normalizeProcessName("C:\\Windows\\Notepad.EXE")).toBe("notepad");
      expect(normalizeExecutableBaseName('"C:\\Windows\\System32\\cmd.exe"')).toBe("cmd");
      expect(normalizeShortcut("  Shift + Ctrl + Del ")).toBe("ctrl+delete+shift");
    });
  });
});
