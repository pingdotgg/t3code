import { describe, expect, it } from "@effect/vitest";

import {
  migrateLegacyInstall,
  parseMigrationArgs,
  type MigrationHost,
} from "./LegacyInstallMigration.ts";

const HOME = "/Users/alice";
const APP_DATA = "/Users/alice/Library/Application Support";
const PLIST = `${HOME}/Library/LaunchAgents/com.trulyfree.trucode.service.plist`;
const OLD_APP = "/Applications/TruHub (Beta).app";

function fakeHost(input: {
  readonly entries: Record<string, "directory" | "symlink" | "file">;
  readonly failRename?: (from: string) => boolean;
  readonly bundleIds?: Record<string, string>;
  readonly alivePolls?: number;
  readonly files?: Record<string, string>;
  readonly links?: Record<string, string>;
  /** Pids alive until osascript asks the old app to quit (or forever, with `stubborn`). */
  readonly running?: readonly number[];
  readonly stubborn?: boolean;
}) {
  const entries = new Map(Object.entries(input.entries));
  const commands: string[] = [];
  const logs = new Map<string, string>();
  let clock = 0;
  let alivePolls = input.alivePolls ?? 0;
  const running = new Set(input.running ?? []);
  const under = (root: string) =>
    [...entries.keys()].filter((path) => path === root || path.startsWith(`${root}/`));
  const host: MigrationHost = {
    platform: "darwin",
    homeDirectory: HOME,
    appDataDirectory: APP_DATA,
    uid: 501,
    kind: (path) => entries.get(path) ?? "missing",
    rename: (from, to) => {
      if (input.failRename?.(from)) throw new Error("EXDEV: cross-device link not permitted");
      for (const path of under(from)) {
        entries.set(to + path.slice(from.length), entries.get(path)!);
        entries.delete(path);
      }
    },
    symlink: (_target, path) => void entries.set(path, "symlink"),
    readFile: (path) => input.files?.[path],
    readLink: (path) => input.links?.[path],
    writeFile: (path) => {
      const parent = path.slice(0, path.lastIndexOf("/"));
      if (!entries.has(parent)) entries.set(parent, "directory");
      entries.set(path, "file");
    },
    remove: (path) => under(path).forEach((entry) => entries.delete(entry)),
    appendLog: (path, text) => {
      logs.set(path, (logs.get(path) ?? "") + text);
      entries.set(path, "file");
    },
    run: (file, args) => {
      commands.push([file, ...args].join(" "));
      if (file === "/usr/bin/osascript" && !input.stubborn) running.clear();
      if (file === "/usr/bin/plutil") {
        const id = input.bundleIds?.[args.at(-1)!];
        if (id === undefined) throw new Error("no such plist");
        return `${id}\n`;
      }
      return "";
    },
    isProcessAlive: (pid) => running.has(pid) || (pid === 4242 && alivePolls-- > 0),
    sleep: (ms) => void (clock += ms),
    now: () => clock,
  };
  return { host, entries, commands, logs };
}

const LEGACY_INSTALL = {
  [`${HOME}/.trucode`]: "directory",
  [`${HOME}/.trucode/userdata/statev2.sqlite`]: "file",
  [`${APP_DATA}/trucode`]: "directory",
  [`${APP_DATA}/trucode/Local Storage`]: "directory",
  [PLIST]: "file",
  [OLD_APP]: "directory",
} as const;

const logLines = (logs: Map<string, string>, path: string) =>
  (logs.get(path) ?? "")
    .trim()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as { step: string; outcome: string; error?: string });

describe("parseMigrationArgs", () => {
  it("reads the bridge's arguments and ignores the rest", () => {
    expect(
      parseMigrationArgs([
        "/app",
        "--legacy-pid=4242",
        "--remove-legacy-app=/Applications/TruHub (Beta).app",
      ]),
    ).toEqual({ legacyPid: 4242, removeLegacyApp: "/Applications/TruHub (Beta).app" });
    expect(parseMigrationArgs(["/app", "--legacy-pid=abc", "thehub://new"])).toEqual({});
  });
});

describe("migrateLegacyInstall", () => {
  it("does nothing and writes no log on a fresh install", () => {
    const { host, entries, commands, logs } = fakeHost({ entries: {} });
    const result = migrateLegacyInstall(host, {});
    expect(result.homeOverride).toBeUndefined();
    expect(result.entries.every((entry) => entry.outcome === "skipped")).toBe(true);
    expect(entries.size).toBe(0);
    expect(commands).toEqual([]);
    expect(logs.size).toBe(0);
  });

  it("moves the home, profile and service, and removes the old app", () => {
    const { host, entries, commands, logs } = fakeHost({
      entries: LEGACY_INSTALL,
      bundleIds: { [`${OLD_APP}/Contents/Info.plist`]: "com.trulyfree.trucode" },
      alivePolls: 3,
    });
    const result = migrateLegacyInstall(host, { legacyPid: 4242 });

    expect(result.homeOverride).toBeUndefined();
    expect(entries.get(`${HOME}/.thehub/userdata/statev2.sqlite`)).toBe("file");
    expect(entries.get(`${HOME}/.trucode`)).toBe("symlink");
    expect(entries.get(`${APP_DATA}/thehub/Local Storage`)).toBe("directory");
    expect(entries.has(`${APP_DATA}/trucode`)).toBe(false);
    expect(entries.has(PLIST)).toBe(false);
    expect(entries.has(OLD_APP)).toBe(false);
    expect(commands[0]).toBe("/bin/launchctl bootout gui/501/com.trulyfree.trucode.service");
    expect(result.restoreService).toBe(true);
    expect(entries.get(`${HOME}/.thehub/restore-background-service`)).toBe("file");
    expect(
      logLines(logs, `${HOME}/.thehub/logs/migration.ndjson`).map(
        ({ step, outcome }) => `${step}:${outcome}`,
      ),
    ).toEqual([
      "wait-legacy-app:exited",
      "legacy-service:removed",
      "home:moved",
      "legacy-home-link:created",
      "profile:moved",
      "legacy-app:removed",
      "legacy-app:skipped",
    ]);
  });

  it("changes nothing and logs nothing when run again", () => {
    const { host, entries, logs } = fakeHost({
      entries: LEGACY_INSTALL,
      bundleIds: { [`${OLD_APP}/Contents/Info.plist`]: "com.trulyfree.trucode" },
    });
    migrateLegacyInstall(host, {});
    const after = new Map(entries);
    const logged = logs.get(`${HOME}/.thehub/logs/migration.ndjson`);

    const again = migrateLegacyInstall(host, {});
    expect(again.homeOverride).toBeUndefined();
    expect(entries).toEqual(after);
    expect(logs.get(`${HOME}/.thehub/logs/migration.ndjson`)).toBe(logged);
  });

  it("leaves both homes and profiles alone when The Hub's already exist", () => {
    const { host, entries } = fakeHost({
      entries: {
        [`${HOME}/.trucode`]: "directory",
        [`${HOME}/.thehub`]: "directory",
        [`${APP_DATA}/trucode`]: "directory",
        [`${APP_DATA}/thehub`]: "directory",
      },
    });
    const before = new Map(entries);
    const result = migrateLegacyInstall(host, {});
    expect(result.homeOverride).toBeUndefined();
    expect(entries).toEqual(before);
  });

  it("keeps using the legacy home when it can't be moved", () => {
    const { host, entries, logs } = fakeHost({
      entries: LEGACY_INSTALL,
      failRename: (from) => from === `${HOME}/.trucode`,
    });
    const result = migrateLegacyInstall(host, {});

    expect(result.homeOverride).toBe(`${HOME}/.trucode`);
    expect(entries.get(`${HOME}/.trucode`)).toBe("directory");
    expect(entries.has(`${HOME}/.thehub`)).toBe(false);
    // The profile is independent of the home, so it still moves.
    expect(entries.get(`${APP_DATA}/thehub`)).toBe("directory");
    const home = logLines(logs, `${HOME}/.trucode/logs/migration.ndjson`).find(
      (entry) => entry.step === "home",
    );
    expect(home).toEqual(
      expect.objectContaining({
        outcome: "failed-using-legacy-home",
        error: "EXDEV: cross-device link not permitted",
      }),
    );
  });

  it("removes only a named TruHub or TruCode app, and only apps with the old bundle id", () => {
    const named = fakeHost({ entries: { "/opt/TruHub-x86_64.AppImage": "file" } });
    migrateLegacyInstall(
      { ...named.host, platform: "linux" },
      { removeLegacyApp: "/opt/TruHub-x86_64.AppImage" },
    );
    expect(named.entries.has("/opt/TruHub-x86_64.AppImage")).toBe(false);

    const other = fakeHost({ entries: { "/Applications/Safari.app": "directory" } });
    migrateLegacyInstall(other.host, { removeLegacyApp: "/Applications/Safari.app" });
    expect(other.entries.has("/Applications/Safari.app")).toBe(true);

    const foreign = fakeHost({
      entries: { [OLD_APP]: "directory" },
      bundleIds: { [`${OLD_APP}/Contents/Info.plist`]: "com.example.other" },
    });
    migrateLegacyInstall(foreign.host, {});
    expect(foreign.entries.has(OLD_APP)).toBe(true);
  });

  const RUNNING_STATE = {
    files: { [`${HOME}/.trucode/userdata/server-runtime.json`]: JSON.stringify({ pid: 700 }) },
    links: { [`${APP_DATA}/trucode/SingletonLock`]: "TF-MAC-71787" },
    running: [700, 71787],
  };

  it("asks a running old app to quit, then migrates once it has", () => {
    const { host, entries, commands } = fakeHost({ entries: LEGACY_INSTALL, ...RUNNING_STATE });
    const result = migrateLegacyInstall(host, {});
    expect(commands).toContain(
      '/usr/bin/osascript -e tell application id "com.trulyfree.trucode" to quit',
    );
    expect(result.homeOverride).toBeUndefined();
    expect(entries.get(`${HOME}/.thehub/userdata/statev2.sqlite`)).toBe("file");
    expect(entries.get(`${APP_DATA}/thehub/Local Storage`)).toBe("directory");
  });

  it("leaves everything in place while the old app keeps running, and moves it next launch", () => {
    const first = fakeHost({ entries: LEGACY_INSTALL, ...RUNNING_STATE, stubborn: true });
    const result = migrateLegacyInstall(first.host, {});

    expect(result.homeOverride).toBe(`${HOME}/.trucode`);
    expect(first.host.now()).toBe(30_000);
    expect(first.entries.get(`${HOME}/.trucode/userdata/statev2.sqlite`)).toBe("file");
    expect(first.entries.has(`${HOME}/.thehub`)).toBe(false);
    expect(first.entries.get(`${APP_DATA}/trucode/Local Storage`)).toBe("directory");
    expect(first.entries.has(OLD_APP)).toBe(true);
    // The service is still restored once the home has moved.
    expect(first.entries.get(`${HOME}/.trucode/restore-background-service`)).toBe("file");
    const deferred = logLines(first.logs, `${HOME}/.trucode/logs/migration.ndjson`).find(
      (entry) => entry.step === "legacy-running",
    );
    expect(deferred?.outcome).toBe("deferred");

    // This run's Electron profile is a placeholder; the next launch replaces it with the old one.
    const placeholder = `${APP_DATA}/thehub/.legacy-profile-pending`;
    expect(first.entries.get(placeholder)).toBe("file");
    const next = fakeHost({
      entries: Object.fromEntries(first.entries) as Record<string, "directory" | "file">,
    });
    const again = migrateLegacyInstall(next.host, {});
    expect(again.homeOverride).toBeUndefined();
    expect(next.entries.get(`${HOME}/.thehub/restore-background-service`)).toBe("file");
    expect(next.entries.get(`${APP_DATA}/thehub/Local Storage`)).toBe("directory");
    expect(next.entries.has(placeholder)).toBe(false);
    expect(next.entries.has(`${APP_DATA}/trucode`)).toBe(false);
  });

  it("ignores pids the old install recorded that are no longer running", () => {
    const { host, entries, commands } = fakeHost({
      entries: LEGACY_INSTALL,
      ...RUNNING_STATE,
      running: [],
    });
    migrateLegacyInstall(host, {});
    expect(commands.some((command) => command.startsWith("/usr/bin/osascript"))).toBe(false);
    expect(entries.get(`${HOME}/.thehub/userdata/statev2.sqlite`)).toBe("file");
  });

  it("stops waiting for the old app after a minute", () => {
    const { host, logs } = fakeHost({ entries: LEGACY_INSTALL, alivePolls: Infinity });
    migrateLegacyInstall(host, { legacyPid: 4242 });
    expect(host.now()).toBe(60_000);
    expect(logLines(logs, `${HOME}/.thehub/logs/migration.ndjson`)[0]).toEqual(
      expect.objectContaining({ step: "wait-legacy-app", outcome: "timed-out" }),
    );
  });
});
