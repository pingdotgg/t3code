import type { BootServiceStatus } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  bootServiceCommandOutcomeUnknown,
  bootServiceRowModel,
  bootServiceTurnOnRestarts,
  bootServiceView,
  type BootServiceView,
} from "./bootServiceState.logic";

const catalogs = import.meta.glob<Record<string, unknown>>("../../../i18n/translations/*.json", {
  eager: true,
  import: "default",
});

const ready = (status: BootServiceStatus): BootServiceView => ({ kind: "ready", status });
const row = (view: BootServiceView, platform: "linux" | "darwin" | null = "linux") =>
  bootServiceRowModel(view, "devbox", platform);

const DESCRIPTION =
  "Installs RuCode on devbox as a background service, so agents there keep working after a reboot and with no app connected.";

describe("bootServiceView", () => {
  it.each([
    [
      "disconnected wins over everything",
      { connected: false, supported: true, status: { _tag: "on" }, failed: true },
      { kind: "unknown", reason: "disconnected" },
    ],
    [
      "a server without the capability is too old",
      { connected: true, supported: false, status: null, failed: false },
      { kind: "unknown", reason: "server-too-old" },
    ],
    [
      "no answer yet is loading",
      { connected: true, supported: true, status: null, failed: false },
      { kind: "loading" },
    ],
    [
      "a failed read with nothing to show is an error",
      { connected: true, supported: true, status: null, failed: true },
      { kind: "unknown", reason: "error" },
    ],
    [
      "a failed refresh keeps the last answer",
      { connected: true, supported: true, status: { _tag: "on" }, failed: true },
      { kind: "ready", status: { _tag: "on" } },
    ],
  ] as const)("%s", (_name, input, expected) => {
    expect(bootServiceView(input as Parameters<typeof bootServiceView>[0])).toEqual(expected);
  });
});

describe("bootServiceRowModel", () => {
  it("hides the row for a disconnected machine", () => {
    expect(row({ kind: "unknown", reason: "disconnected" })).toBeNull();
  });

  it("shows the title and description with no switch or status while loading", () => {
    expect(row({ kind: "loading" })).toEqual({
      title: "Start RuCode when devbox boots",
      description: DESCRIPTION,
      status: null,
      control: null,
      linger: null,
    });
  });

  it("titles a Mac's row for login before any status arrives", () => {
    expect(row({ kind: "loading" }, "darwin")?.title).toBe(
      "Start RuCode when you log in to devbox",
    );
  });

  it("offers Retry when the status read fails", () => {
    expect(row({ kind: "unknown", reason: "error" })).toMatchObject({
      status: { text: "Couldn't check the service", tone: "destructive" },
      control: { kind: "retry" },
    });
  });

  it("asks for a newer server without a switch", () => {
    expect(row({ kind: "unknown", reason: "server-too-old" })).toMatchObject({
      status: { text: "Needs a newer RuCode on devbox", tone: "muted" },
      control: null,
    });
  });

  it("shows a not-installed service as off with an available switch", () => {
    expect(row(ready({ _tag: "off", startsAt: "boot", turnOnRestartsServer: true }))).toMatchObject(
      {
        title: "Start RuCode when devbox boots",
        status: { text: "Not installed · agents here stop if devbox restarts" },
        control: { kind: "switch", checked: false, disabled: false },
      },
    );
  });

  it.each([
    [
      "boot",
      "Start RuCode when devbox boots",
      "Doesn't start at boot · service running until it stops",
    ],
    [
      "login",
      "Start RuCode when you log in to devbox",
      "Doesn't start at login · service running until it stops",
    ],
  ] as const)(
    "shows a service that runs but is not enabled at %s as off",
    (startsAt, title, text) => {
      expect(
        row(ready({ _tag: "off", startsAt, turnOnRestartsServer: false }), "linux"),
      ).toMatchObject({ title, status: { text }, control: { checked: false, disabled: false } });
    },
  );

  it("shows installing with the switch on and disabled", () => {
    expect(row(ready({ _tag: "installing", startsAt: "boot" }))).toMatchObject({
      status: { text: "Installing the service…" },
      control: { kind: "switch", checked: true, disabled: true },
    });
  });

  it.each([
    ["boot", "Start RuCode when devbox boots", "Starts at boot · service running"],
    ["login", "Start RuCode when you log in to devbox", "Starts at login · service running"],
  ] as const)("shows an enabled service at %s as on", (startsAt, title, text) => {
    expect(row(ready({ _tag: "on", startsAt, version: "1.2.3" }), "linux")).toMatchObject({
      title,
      status: { text, tone: "muted" },
      control: { kind: "switch", checked: true, disabled: false },
      linger: null,
    });
  });

  it("shows the linger command when the service stops at sign-out", () => {
    expect(
      row(
        ready({
          _tag: "needs-lingering",
          startsAt: "boot",
          lingerCommand: "sudo loginctl enable-linger dev",
        }),
      ),
    ).toMatchObject({
      status: { text: "Service running · stops when you sign out of devbox" },
      control: { kind: "switch", checked: true, disabled: false },
      linger: {
        instruction: "Run this once on devbox so it keeps running after you sign out:",
        command: "sudo loginctl enable-linger dev",
      },
    });
  });

  it.each([
    ["user-manager-unavailable", "devbox has no systemd user manager for your account."],
    [
      "linger-unavailable",
      "devbox can't report whether your services keep running after you sign out.",
    ],
    ["runtime-download-failed", "The RuCode runtime for this version couldn't be downloaded."],
    ["other-home-installed", "The service on devbox already runs a different RuCode home."],
    ["update-pending", "A service update is still in progress. Try again once it finishes."],
    ["command-failed", "A service manager command failed."],
  ] as const)("explains a %s failure and keeps the switch available", (reason, sentence) => {
    expect(
      row(
        ready({
          _tag: "failed",
          startsAt: "boot",
          reason,
          detail: "systemctl exited 1; see ~/.t3/logs/service.log",
          turnOnRestartsServer: true,
        }),
      ),
    ).toEqual({
      title: "Start RuCode when devbox boots",
      description: DESCRIPTION,
      status: {
        text: `Couldn't install the service: ${sentence}`,
        tone: "destructive",
        detail: "systemctl exited 1; see ~/.t3/logs/service.log",
        howToFix: true,
      },
      control: { kind: "switch", checked: false, disabled: false },
      linger: null,
    });
  });

  it("says another server holds the machine and offers the switch again", () => {
    expect(
      row(
        ready({
          _tag: "failed",
          startsAt: "login",
          reason: "another-server-running",
          detail: null,
          turnOnRestartsServer: true,
        }),
      ),
    ).toMatchObject({
      title: "Start RuCode when you log in to devbox",
      status: {
        text: "Another RuCode server is running on devbox, so the service is waiting",
        detail: null,
        howToFix: true,
      },
      control: { kind: "switch", checked: false, disabled: false },
    });
  });

  it.each([
    [
      "desktop-app-hosted",
      "The RuCode app on this computer runs RuCode here, so it can't also run as a background service.",
    ],
    ["dev-server", "This is a development server, so it never installs a background service."],
    ["unsupported-platform", "RuCode can't run as a background service on devbox yet."],
    [
      "no-service-manager",
      "devbox has no service manager RuCode can use, such as systemd or launchd.",
    ],
  ] as const)("disables the switch when %s", (reason, text) => {
    expect(row(ready({ _tag: "unavailable", reason }))).toMatchObject({
      status: { text, tone: "muted", howToFix: false },
      control: { kind: "switch", checked: false, disabled: true },
    });
  });
});

describe("bootServiceTurnOnRestarts", () => {
  it.each([
    [ready({ _tag: "off", startsAt: "boot", turnOnRestartsServer: true }), true],
    [ready({ _tag: "off", startsAt: "boot", turnOnRestartsServer: false }), false],
    [
      ready({
        _tag: "failed",
        startsAt: "boot",
        reason: "command-failed",
        detail: null,
        turnOnRestartsServer: true,
      }),
      true,
    ],
    [
      ready({
        _tag: "failed",
        startsAt: "boot",
        reason: "command-failed",
        detail: null,
        turnOnRestartsServer: false,
      }),
      false,
    ],
    [ready({ _tag: "on", startsAt: "boot", version: "1" }), false],
    [{ kind: "loading" } as const, false],
  ])("%#", (view, expected) => {
    expect(bootServiceTurnOnRestarts(view)).toBe(expected);
  });
});

describe("bootServiceCommandOutcomeUnknown", () => {
  it.each([
    [{ _tag: "RpcClientError", message: "boom" }, true],
    [{ _tag: "EnvironmentRpcUnavailableError", message: "devbox is not connected." }, true],
    [new Error("SocketCloseError: 1006"), true],
    [{ _tag: "BootServiceControlError", reason: "busy", message: "busy" }, false],
    [{ _tag: "EnvironmentAuthorizationError", message: "denied" }, false],
    [new Error("Something else broke"), false],
    [null, false],
    ["text", false],
  ])("%o → %s", (error, expected) => {
    expect(bootServiceCommandOutcomeUnknown(error)).toBe(expected);
  });
});

describe("translated boot-service strings", () => {
  const english = catalogs["../../../i18n/translations/en.json"]!;
  const icu = (entry: unknown): string => {
    if (typeof entry === "string") return entry;
    if (!Array.isArray(entry)) return String(entry);
    return entry
      .map((part: unknown) => {
        if (!Array.isArray(part)) return icu(part);
        const [name, type, branches] = part as [string, string?, Record<string, unknown>?];
        if (type === undefined || branches === undefined) return `{${name}}`;
        const cases = Object.entries(branches).map(([branch, body]) => `${branch} {${icu(body)}}`);
        return `{${name}, ${type}, ${cases.join(" ")}}`;
      })
      .join("");
  };
  const variables = (message: unknown) =>
    [...new Set(icu(message).match(/\{(?:machine|names|reason|count)\b/g))].sort();

  it.each([
    "Start RuCode when {machine} boots",
    "Start RuCode when you log in to {machine}",
    "Start RuCode when {machine} boots?",
    "Start RuCode when you log in to {machine}?",
    "Installs RuCode on {machine} as a background service, so agents there keep working after a reboot and with no app connected.",
    "RuCode installs a background service on {machine} and restarts its server under that service.",
    "{count, plural, one {The agent running there ({names}) restarts with it and carries on from its last step.} other {The {count} agents running there ({names}) restart with it and carry on from their last step.}}",
    "Not installed · agents here stop if {machine} restarts",
    "Service running · stops when you sign out of {machine}",
    "Run this once on {machine} so it keeps running after you sign out:",
    "Another RuCode server is running on {machine}, so the service is waiting",
    "Couldn't install the service: {reason}",
    "Couldn't turn on the service on {machine}",
    "Couldn't turn off the service on {machine}",
  ])("keeps the variables of %j in every locale", (source) => {
    const key = Object.keys(english).find((entry) => icu(english[entry]) === source);
    expect(key).toBeDefined();
    expect(Object.keys(catalogs).length).toBeGreaterThan(1);
    for (const [path, catalog] of Object.entries(catalogs)) {
      expect(variables(catalog[key!]), path).toEqual(variables(source));
    }
  });
});
