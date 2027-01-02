// oxlint-disable effecttsgo/node-builtin-import -- host-side automation over plain processes and files.
/** The phones a run can use: Android over adb, an iPhone over devicectl, and iOS simulators. */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { androidSdk, type App } from "./build.ts";
import { CACHE, exec, sleep } from "./system.ts";

/** The recorder's folder in the app's own storage. */
const FOLDER = "mobile-experiment";

export interface Phone {
  readonly id: string;
  /** Phones of one model are compared together. */
  readonly model: string;
  readonly platform: "android" | "ios" | "ios-simulator";
  /** The Android architecture the phone installs. */
  readonly abi?: string;
  /** The address on which the phone reaches this machine's `port`. */
  readonly reach: (port: number) => Promise<string>;
  /** Throws when the phone cannot be measured now, such as while it is locked. */
  readonly check: () => Promise<void>;
  /** Battery temperature in °C, where the phone tells. */
  readonly temperature: () => Promise<number | null>;
  /** Keeps the screen on. `restore` undoes this and `reach`. */
  readonly prepare: () => Promise<void>;
  readonly restore: () => Promise<void>;
  readonly hasApp: (appId: string) => Promise<boolean>;
  /**
   * Saves a copy of the installed app to restore later. Android keeps it in the cache, simulators
   * in `directory`. Returns null if no copy is possible.
   */
  readonly backUp: (appId: string, directory: string) => Promise<string | null>;
  readonly install: (app: Pick<App, "file" | "appId">) => Promise<void>;
  readonly uninstall: (appId: string) => Promise<void>;
  readonly write: (appId: string, path: string, text: string) => Promise<void>;
  readonly read: (appId: string, path: string) => Promise<string | null>;
  readonly remove: (appId: string) => Promise<void>;
  /** Ends the app and starts it cold. */
  readonly launch: (appId: string, url?: string) => Promise<void>;
  readonly leave: () => Promise<void>;
  readonly comeBack: (appId: string) => Promise<void>;
}

const temporary = (name: string) => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), name));

/** This machine's local network address. Used by the `hosts` command and as an iPhone fallback. */
export function lanAddress(): string {
  const found = Object.values(NodeOS.networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .find(
      (entry) => entry.family === "IPv4" && !entry.internal && !entry.address.startsWith("100."),
    );
  if (found === undefined) throw new Error("This machine has no local network address.");
  return found.address;
}

async function androidPhone(adb: string, id: string): Promise<Phone> {
  const run = (...args: string[]) => exec(adb, ["-s", id, ...args], { timeoutMs: 300_000 });
  const shell = async (command: string) => (await run("shell", command)).trim();
  const abi = await shell("getprop ro.product.cpu.abi");
  const model = `${await shell("getprop ro.product.model")} (${abi})`;
  const activity = (appId: string) => `${appId}/com.t3tools.t3code.dev.MainActivity`;
  const files = (appId: string) => `/sdcard/Android/data/${appId}/files/${FOLDER}`;
  const ports = new Set<number>();
  /** What a run must put back. */
  const before = NodePath.join(CACHE, "before", id.replace(/[^\w.-]/gu, "_"));
  const stayOnFile = NodePath.join(before, "stay-on");
  const screenProblem = async () => {
    const window = await shell("dumpsys window; dumpsys power | grep mWakefulness=");
    if (!window.includes("mWakefulness=Awake")) return `${id}: the screen is off.`;
    return /mDreamingLockscreen=true|isKeyguardShowing=true/u.test(window)
      ? `${id} is locked.`
      : null;
  };
  return {
    id,
    model,
    abi,
    platform: "android",
    // Over USB, so a busy Wi-Fi does not add to the noise.
    reach: async (port) => {
      await run("reverse", `tcp:${port}`, `tcp:${port}`);
      ports.add(port);
      return `http://127.0.0.1:${port}`;
    },
    check: async () => {
      const problem = await screenProblem();
      if (problem !== null) throw new Error(problem);
      const thermal = /Thermal Status: (\d)/u.exec(await shell("dumpsys thermalservice"))?.[1];
      if (Number(thermal ?? 0) > 1) throw new Error(`${id} is throttling (status ${thermal}).`);
    },
    temperature: async () => {
      const tenths = /temperature: (\d+)/u.exec(await shell("dumpsys battery"))?.[1];
      return tenths === undefined ? null : Number(tenths) / 10;
    },
    prepare: async () => {
      // Kept in a file too, for the run after one that was killed.
      if (!NodeFS.existsSync(stayOnFile)) {
        NodeFS.mkdirSync(before, { recursive: true });
        NodeFS.writeFileSync(
          stayOnFile,
          await shell("settings get global stay_on_while_plugged_in"),
        );
      }
      // On any charger: `usb` misses a phone on a powered hub, which reports AC.
      await shell("svc power stayon true; input keyevent KEYCODE_WAKEUP");
      // A screen that was off takes a moment to show its keyguard, which can only then be dismissed.
      for (let attempt = 0; attempt < 10 && (await screenProblem()) !== null; attempt++) {
        await shell("wm dismiss-keyguard");
        await sleep(1_000);
      }
    },
    restore: async () => {
      for (const port of ports) await run("reverse", "--remove", `tcp:${port}`).catch(() => {});
      ports.clear();
      if (!NodeFS.existsSync(stayOnFile)) return;
      const stayOn = NodeFS.readFileSync(stayOnFile, "utf8");
      await shell(`settings put global stay_on_while_plugged_in ${stayOn === "null" ? 0 : stayOn}`);
      NodeFS.rmSync(stayOnFile);
    },
    hasApp: async (appId) =>
      (await shell(`pm list packages ${appId}`)).split("\n").includes(`package:${appId}`),
    backUp: async (appId) => {
      const paths = (await shell(`pm path ${appId}`)).split("\n");
      if (paths.length !== 1) return null;
      const [now, file] = ["now.apk", "before.apk"].map((name) => NodePath.join(before, name));
      NodeFS.mkdirSync(before, { recursive: true });
      await run("pull", paths[0]!.replace("package:", "").trim(), now!);
      // A run that crashed left its test build on the phone, and the earlier app here.
      const crashed =
        NodeFS.existsSync(file!) && NodeFS.readFileSync(now!).includes("assets/t3-experiment.json");
      if (crashed) NodeFS.rmSync(now!);
      else NodeFS.renameSync(now!, file!);
      return file!;
    },
    install: async ({ file, appId }) => {
      // An incremental install, adb's default for a signed APK, reads the app through a slower file system.
      await run("install", "--no-incremental", "-r", "-d", file);
      // A sideloaded app starts out interpreted. Play compiles the baseline profile on install.
      await shell(`cmd package compile -m speed-profile -f ${appId}`);
    },
    uninstall: async (appId) => void (await run("uninstall", appId)),
    write: async (appId, path, text) => {
      const directory = temporary("t3-request-");
      const file = NodePath.join(directory, "file");
      NodeFS.writeFileSync(file, text);
      // The folder is adb's. Its mode lets the app use it, and gives adb what the app puts there.
      await shell(`mkdir -p ${files(appId)} && chmod 2777 ${files(appId)}`);
      await run("push", file, `${files(appId)}/${path}`);
      NodeFS.rmSync(directory, { recursive: true });
    },
    read: (appId, path) =>
      run("exec-out", `cat ${files(appId)}/${path} 2>/dev/null`).catch(() => null),
    // A running app would write its recording again.
    remove: async (appId) => void (await shell(`am force-stop ${appId}; rm -rf ${files(appId)}`)),
    launch: async (appId, url) => {
      await shell(
        `am force-stop ${appId}; ${url === undefined ? `am start -n ${activity(appId)}` : `am start -a android.intent.action.VIEW -d '${url}' ${appId}`}`,
      );
    },
    leave: async () => void (await shell("input keyevent KEYCODE_HOME")),
    comeBack: async (appId) => void (await shell(`am start -n ${activity(appId)}`)),
  };
}

async function simulator(id: string, model: string): Promise<Phone> {
  const simctl = (...args: string[]) => exec("xcrun", ["simctl", ...args]);
  const files = async (appId: string) =>
    NodePath.join(
      (await simctl("get_app_container", id, appId, "data")).trim(),
      "Documents",
      FOLDER,
    );
  return {
    id,
    model,
    platform: "ios-simulator",
    reach: async (port) => `http://127.0.0.1:${port}`,
    check: async () => {},
    temperature: async () => null,
    prepare: async () => {},
    restore: async () => {},
    hasApp: (appId) =>
      simctl("get_app_container", id, appId).then(
        () => true,
        () => false,
      ),
    backUp: async (appId, directory) => {
      const file = NodePath.join(directory, "Before.app");
      await exec("cp", ["-Rc", (await simctl("get_app_container", id, appId)).trim(), file]);
      return file;
    },
    install: async ({ file }) => void (await simctl("install", id, file)),
    uninstall: async (appId) => void (await simctl("uninstall", id, appId)),
    write: async (appId, path, text) => {
      const folder = await files(appId);
      NodeFS.mkdirSync(folder, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(folder, path), text);
    },
    read: async (appId, path) => {
      const file = NodePath.join(await files(appId), path);
      return NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8") : null;
    },
    remove: async (appId) => {
      await simctl("terminate", id, appId).catch(() => {});
      NodeFS.rmSync(await files(appId), { recursive: true, force: true });
    },
    launch: async (appId, url) => {
      await simctl("terminate", id, appId).catch(() => {});
      if (url === undefined) await simctl("launch", id, appId);
      else {
        // Without this, the simulator first asks whether to open the app.
        await simctl(
          "spawn",
          id,
          "defaults",
          "write",
          "com.apple.launchservices.schemeapproval",
          `com.apple.CoreSimulator.CoreSimulatorBridge-->${new URL(url).protocol.slice(0, -1)}`,
          appId,
        );
        await simctl("openurl", id, url);
      }
    },
    leave: async () => void (await simctl("launch", id, "com.apple.Preferences")),
    comeBack: async (appId) => void (await simctl("launch", id, appId)),
  };
}

async function devicectl(...[group, ...args]: string[]): Promise<unknown> {
  const directory = temporary("devicectl-");
  const output = NodePath.join(directory, "output.json");
  try {
    // Ahead of the command, whose own arguments may end with ones for the app.
    await exec("xcrun", ["devicectl", group!, "--quiet", "--json-output", output, ...args], {
      timeoutMs: 300_000,
    });
    return (JSON.parse(NodeFS.readFileSync(output, "utf8")) as { readonly result: unknown }).result;
  } finally {
    NodeFS.rmSync(directory, { recursive: true });
  }
}

interface ConnectedIphone {
  readonly identifier: string;
  readonly deviceProperties: { readonly name: string };
  readonly hardwareProperties: { readonly udid: string; readonly marketingName: string };
}

function iphone({ hardwareProperties }: ConnectedIphone): Phone {
  const id = hardwareProperties.udid;
  const device = ["--device", id];
  const start = async (...args: string[]) =>
    void (await devicectl("device", "process", "launch", ...device, ...args));
  const container = (appId: string) => [
    "--domain-type",
    "appDataContainer",
    "--domain-identifier",
    appId,
  ];
  const copy = async (direction: "to" | "from", appId: string, from: string, to: string) =>
    void (await devicectl(
      "device",
      "copy",
      direction,
      ...device,
      ...container(appId),
      "--source",
      from,
      "--destination",
      to,
    ));
  const through = async <A>(use: (file: string) => Promise<A>) => {
    const directory = temporary("t3-iphone-");
    try {
      return await use(NodePath.join(directory, "file"));
    } finally {
      NodeFS.rmSync(directory, { recursive: true });
    }
  };
  const write = (appId: string, path: string, text: string) =>
    through(async (file) => {
      NodeFS.writeFileSync(file, text);
      await copy("to", appId, file, `Documents/${FOLDER}/${path}`);
    });
  return {
    id,
    model: hardwareProperties.marketingName,
    platform: "ios",
    reach: async (port) => {
      // Over the cable. On the local network iOS first asks a person for permission.
      const { connectionProperties } = (await devicectl(
        "device",
        "info",
        "details",
        ...device,
      )) as { readonly connectionProperties: { readonly tunnelIPAddress?: string } };
      const prefix = connectionProperties.tunnelIPAddress?.split("::")[0];
      const ours = Object.values(NodeOS.networkInterfaces())
        .flatMap((entries) => entries ?? [])
        .find((entry) => prefix !== undefined && entry.address.startsWith(`${prefix}::`));
      return `http://${ours === undefined ? lanAddress() : `[${ours.address}]`}:${port}`;
    },
    check: async () => {
      const state = (await devicectl("device", "info", "lockState", ...device)) as {
        readonly passcodeRequired?: boolean;
      };
      if (state.passcodeRequired) throw new Error(`${id} is locked.`);
    },
    temperature: async () => null,
    // iOS has no command for this, so the README asks for Auto-Lock: Never.
    prepare: async () => {},
    restore: async () => {},
    hasApp: async (appId) => {
      const { apps } = (await devicectl("device", "info", "apps", ...device)) as {
        readonly apps: ReadonlyArray<{ readonly bundleIdentifier: string }>;
      };
      return apps.some((app) => app.bundleIdentifier === appId);
    },
    backUp: async () => null,
    install: async ({ file }) =>
      void (await devicectl("device", "install", "app", ...device, file)),
    uninstall: async (appId) =>
      void (await devicectl("device", "uninstall", "app", ...device, appId)),
    write,
    read: (appId, path) =>
      through(async (file) => {
        await copy("from", appId, `Documents/${FOLDER}/${path}`, file);
        return NodeFS.readFileSync(file, "utf8");
      }).catch(() => null),
    // devicectl cannot delete a file. An empty request is none, once the app that still has the last
    // one in memory is gone.
    remove: async (appId) => {
      await write(appId, "request.json", "{}");
      const { runningProcesses } = (await devicectl("device", "info", "processes", ...device)) as {
        readonly runningProcesses: ReadonlyArray<{
          readonly executable?: string;
          readonly processIdentifier: number;
        }>;
      };
      for (const { executable, processIdentifier } of runningProcesses) {
        if (executable?.endsWith("/T3CodeDev.app/T3CodeDev") !== true) continue;
        const pid = ["--pid", String(processIdentifier), "--kill"];
        await devicectl("device", "process", "terminate", ...device, ...pid);
      }
    },
    launch: (appId, url) =>
      start("--terminate-existing", ...(url === undefined ? [] : ["--payload-url", url]), appId),
    leave: () => start("com.apple.Preferences"),
    comeBack: (appId) => start(appId),
  };
}

/** Finds each named phone. Names come from `adb devices`, `simctl list` and `devicectl list devices`. */
export async function connect(names: ReadonlyArray<string>): Promise<Phone[]> {
  const sdk = androidSdk();
  const adb = sdk === null ? "adb" : NodePath.join(sdk, "platform-tools/adb");
  const serials = await exec(adb, ["devices"]).then(
    (text) => [...text.matchAll(/^(\S+)\tdevice$/gmu)].map((match) => match[1]!),
    (): string[] => [],
  );
  const simulators = await exec("xcrun", ["simctl", "list", "devices", "booted", "--json"]).then(
    (text) =>
      Object.values(
        (JSON.parse(text) as { devices: Record<string, { udid: string; name: string }[]> }).devices,
      ).flat(),
    () => [],
  );
  let iphones: ReadonlyArray<ConnectedIphone> | null = null;
  const phones: Phone[] = [];
  for (const name of names) {
    const booted = simulators.find((entry) => entry.udid === name || entry.name === name);
    if (serials.includes(name)) phones.push(await androidPhone(adb, name));
    else if (booted !== undefined) phones.push(await simulator(booted.udid, booted.name));
    else {
      iphones ??= await devicectl("list", "devices").then(
        (result) => (result as { devices: ConnectedIphone[] }).devices,
        () => [],
      );
      const found = iphones.find((entry) =>
        [entry.identifier, entry.hardwareProperties.udid, entry.deviceProperties.name].includes(
          name,
        ),
      );
      if (found === undefined)
        throw new Error(
          `No phone "${name}". Android: ${serials.join(", ") || "none"}. Booted simulators: ${simulators.map((entry) => entry.udid).join(", ") || "none"}.`,
        );
      phones.push(iphone(found));
    }
  }
  const [first] = phones;
  if (first === undefined) throw new Error("Name a phone with --device.");
  if (new Set(phones.map((phone) => phone.id)).size < phones.length)
    throw new Error("The same phone is named twice.");
  if (phones.some((phone) => phone.platform !== first.platform))
    throw new Error("All phones of one experiment must use the same platform.");
  return phones;
}
