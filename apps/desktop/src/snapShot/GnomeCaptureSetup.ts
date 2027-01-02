// oxlint-disable effecttsgo/node-builtin-import -- GNOME's per-user installation is a native adapter boundary.
// oxlint-disable effecttsgo/global-timers -- Bound calls into the user's desktop session.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { Message, sessionBus, type MessageBus, type MessageLike } from "dbus-next";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { DesktopCaptureExtensionState } from "@t3tools/contracts/ipc";

import { GNOME_CAPTURE_FILES, GNOME_CAPTURE_UUID } from "./gnomeCaptureBundle.ts";

const SHELL = "org.gnome.Shell";
const SHELL_PATH = "/org/gnome/Shell";
const EXTENSIONS = "org.gnome.Shell.Extensions";
const NumberValue = Schema.Struct({ value: Schema.Number });
const decodeInfo = Schema.decodeUnknownSync(
  Schema.Struct({
    state: Schema.optional(NumberValue),
    version: Schema.optional(NumberValue),
    error: Schema.optional(Schema.Struct({ value: Schema.String })),
  }),
);
const decodeProperties = Schema.decodeUnknownSync(
  Schema.Struct({
    ShellVersion: Schema.Struct({ value: Schema.String }),
    UserExtensionsEnabled: Schema.Struct({ value: Schema.Boolean }),
  }),
);
// GNOME registers an extension only when its metadata has all of these.
const Metadata = Schema.Struct({
  uuid: Schema.Literal(GNOME_CAPTURE_UUID),
  name: Schema.NonEmptyString,
  description: Schema.NonEmptyString,
  version: Schema.Number,
  "shell-version": Schema.NonEmptyArray(Schema.String),
});
const decodeMetadata = Schema.decodeUnknownSync(Schema.fromJsonString(Metadata));
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const isMetadata = Schema.is(Metadata);
const hasVersion = Schema.is(Schema.Struct({ version: Schema.Number }));

type SetupPaths = { readonly bundle: string; readonly dataHome: string };

const installedPath = (dataHome: string) =>
  NodePath.join(dataHome, "gnome-shell", "extensions", GNOME_CAPTURE_UUID);

const NON_DIRECTORY_MESSAGE =
  "The extension installation is not a regular directory. Manage it in GNOME Extensions instead.";
const RESTART_MESSAGE =
  "Installed. Save your work, sign out of GNOME and sign back in, then return here to enable the extension. Restarting T3 Code alone is not enough.";

function ignoreMissing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== "ENOENT") throw error;
  return undefined;
}

// Damaged metadata can still name a version, which the downgrade guards need.
async function readInstalledMetadata(dataHome: string) {
  const raw = await NodeFSP.readFile(
    NodePath.join(installedPath(dataHome), "metadata.json"),
    "utf8",
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOTDIR") throw new Error(NON_DIRECTORY_MESSAGE);
    return ignoreMissing(error);
  });
  if (raw === undefined) return undefined;
  const json = Option.getOrUndefined(decodeJson(raw));
  return { complete: isMetadata(json), version: hasVersion(json) ? json.version : undefined };
}

async function isPayloadIncomplete(dataHome: string) {
  const files = await Promise.all(
    GNOME_CAPTURE_FILES.map((name) =>
      NodeFSP.stat(NodePath.join(installedPath(dataHome), name)).catch(ignoreMissing),
    ),
  );
  return files.some((file) => !file?.isFile());
}

// GNOME keeps reporting the load error it hit on a missing file until the next login.
let missingPayloadError: string | undefined;

const NEWER_MESSAGE = "A newer extension is installed. Update T3 Code instead of replacing it.";

export async function installGnomeCaptureBundle({ bundle, dataHome }: SetupPaths) {
  const metadata = decodeMetadata(
    await NodeFSP.readFile(NodePath.join(bundle, "metadata.json"), "utf8"),
  );
  const parent = NodePath.join(dataHome, "gnome-shell", "extensions");
  const target = installedPath(dataHome);
  await NodeFSP.mkdir(parent, { recursive: true });
  const existing = await NodeFSP.lstat(target).catch(ignoreMissing);
  if (existing && (!existing.isDirectory() || existing.isSymbolicLink()))
    throw new Error(NON_DIRECTORY_MESSAGE);
  if (existing) {
    const installed = await readInstalledMetadata(dataHome);
    if ((installed?.version ?? 0) > metadata.version) throw new Error(NEWER_MESSAGE);
  }
  const staged = await NodeFSP.mkdtemp(NodePath.join(parent, ".t3-capture-install-"));
  let backup: string | undefined;
  try {
    for (const name of GNOME_CAPTURE_FILES) {
      await NodeFSP.copyFile(NodePath.join(bundle, name), NodePath.join(staged, name));
      await NodeFSP.chmod(NodePath.join(staged, name), 0o644);
    }
    await NodeFSP.chmod(staged, 0o755);
    if (existing) {
      const backupParent = NodePath.join(dataHome, "t3code", "extension-backups");
      await NodeFSP.mkdir(backupParent, { recursive: true });
      backup = NodePath.join(
        await NodeFSP.mkdtemp(NodePath.join(backupParent, "capture-")),
        GNOME_CAPTURE_UUID,
      );
      await NodeFSP.rename(target, backup);
    }
    try {
      await NodeFSP.rename(staged, target);
    } catch (error) {
      if (backup) await NodeFSP.rename(backup, target);
      throw error;
    }
  } finally {
    await NodeFSP.rm(staged, { recursive: true, force: true });
  }
}

export class GnomeCaptureSetup {
  private readonly disconnected: Promise<never>;
  private readonly paths: SetupPaths;
  private readonly bus: MessageBus;
  private failure: Error | undefined;
  constructor(paths: SetupPaths, bus: MessageBus = sessionBus()) {
    this.paths = paths;
    this.bus = bus;
    this.disconnected = new Promise((_, reject) =>
      bus.on("error", (error: Error) => {
        this.failure = error;
        reject(error);
      }),
    );
    void this.disconnected.catch(() => undefined);
  }

  close() {
    this.bus.disconnect();
  }

  private async call(message: Omit<MessageLike, "destination" | "path">) {
    if (this.failure) throw this.failure;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const reply = await Promise.race([
        this.bus.call(new Message({ destination: SHELL, path: SHELL_PATH, ...message })),
        this.disconnected,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  "GNOME did not respond. Sign in to a GNOME Wayland session and try again.",
                ),
              ),
            5_000,
          );
        }),
      ]);
      if (!reply) throw new Error("GNOME returned no setup information.");
      return reply.body[0] as unknown;
    } finally {
      clearTimeout(timer);
    }
  }

  async state(): Promise<DesktopCaptureExtensionState> {
    try {
      const [properties, info, bundled, installed] = await Promise.all([
        this.call({
          interface: "org.freedesktop.DBus.Properties",
          member: "GetAll",
          signature: "s",
          body: [EXTENSIONS],
        }).then(decodeProperties),
        this.call({
          interface: EXTENSIONS,
          member: "GetExtensionInfo",
          signature: "s",
          body: [GNOME_CAPTURE_UUID],
        }).then(decodeInfo),
        NodeFSP.readFile(NodePath.join(this.paths.bundle, "metadata.json"), "utf8").then(
          decodeMetadata,
        ),
        readInstalledMetadata(this.paths.dataHome),
      ]);
      const major = properties.ShellVersion.value.split(".")[0]!;
      if (!bundled["shell-version"].includes(major))
        return {
          status: "unsupported",
          message: `The bundled extension supports GNOME ${bundled["shell-version"].join(", ")}. This session runs GNOME ${major}.`,
        };
      if (!info.state && !installed)
        return {
          status: "not-installed",
          message:
            "Install the bundled extension to capture the active window without a picker. No download or administrator password is needed.",
        };
      const running = info.state?.value === 1;
      const enabled = {
        status: "enabled",
        message: "The T3 Code extension is running. Active-window snapshots are available.",
      } as const;
      const damaged = async () => {
        // The installer never replaces a linked directory, so do not offer the reinstall.
        const target = await NodeFSP.lstat(installedPath(this.paths.dataHome)).catch(ignoreMissing);
        if (target?.isSymbolicLink())
          return { status: "error", message: NON_DIRECTORY_MESSAGE } as const;
        if (Math.max(installed?.version ?? 0, info.version?.value ?? 0) > bundled.version)
          return { status: "error", message: NEWER_MESSAGE } as const;
        return {
          status: "update-required",
          message:
            "The installed extension is incomplete or damaged. Reinstall it, then sign out and back in.",
        } as const;
      };
      // What GNOME already loaded keeps running until the next login, and can still be disabled.
      if (installed && !installed.complete) return running ? enabled : damaged();
      const installedVersion = installed?.version ?? info.version?.value ?? 0;
      if (installedVersion < bundled.version)
        return {
          status: "update-required",
          message:
            "A newer extension is bundled with this app. Install it, then sign out and back in to load the update.",
        };
      if (installed && (!info.state || (info.version && installedVersion > info.version.value)))
        return { status: "restart-required", message: RESTART_MESSAGE };
      if (!properties.UserExtensionsEnabled.value)
        return {
          status: "extensions-disabled",
          message:
            "GNOME has disabled user extensions. Turn on Extensions in the GNOME Extensions app, then check again. T3 Code will not enable your other extensions for you.",
        };
      if (running) return enabled;
      if (info.state?.value === 3 || info.state?.value === 4) {
        // Settings refreshes on every window focus, so look at the payload only once GNOME has
        // failed to load it.
        const error = info.error?.value ?? "";
        if (await isPayloadIncomplete(this.paths.dataHome)) {
          missingPayloadError = error;
          return damaged();
        }
        if (error === missingPayloadError)
          return { status: "restart-required", message: RESTART_MESSAGE };
        return {
          status: "error",
          message:
            info.error?.value ||
            "GNOME could not load the extension. Check GNOME Extensions for details, or sign out and back in.",
        };
      }
      return {
        status: "disabled",
        message:
          "Enable the T3 Code extension to allow active-window snapshots. You can disable it here at any time.",
      };
    } catch (error) {
      return {
        status: "error",
        message: error instanceof Error ? error.message : "Could not check GNOME extension setup.",
      };
    }
  }

  async perform(action: "install-extension" | "enable-extension" | "disable-extension") {
    const state = await this.state();
    if (action === "install-extension") {
      if (state.status !== "not-installed" && state.status !== "update-required")
        throw new Error(state.message);
      await installGnomeCaptureBundle(this.paths);
      // GNOME discovers a newly installed local extension at the next login.
      return;
    }
    if (action === "enable-extension" && state.status !== "disabled")
      throw new Error(state.message);
    const result = await this.call({
      interface: EXTENSIONS,
      member: action === "enable-extension" ? "EnableExtension" : "DisableExtension",
      signature: "s",
      body: [GNOME_CAPTURE_UUID],
    });
    if (result !== true)
      throw new Error("GNOME has not loaded the extension. Sign out and back in, then try again.");
  }
}
