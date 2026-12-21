import {
  type DeviceError,
  type DeviceHostId,
  type DeviceHostSummary,
  type DeviceId,
  type DevicePlatform,
  type DeviceServiceState,
  type DeviceSummary,
  DeviceToolUnavailableError,
  LOCAL_DEVICE_HOST_ID,
  type ThreadId,
} from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ARGENT_CLAIM_IDLE_SECONDS, type ArgentClaimOutcome } from "../../../device/Argent.ts";
import * as DeviceService from "../../../device/DeviceService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { threadWorkspaceRoot } from "../../../project/threadWorkspaceRoot.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { DeviceScreenshotToolkit, DeviceStandardToolkit, DeviceToolkit } from "./tools.ts";

function agentDeviceTargetArgs(device: DeviceSummary): ReadonlyArray<string> {
  return device.platform === "ios"
    ? ["--platform", "ios", "--udid", device.id]
    : ["--platform", "android", "--serial", device.id];
}

const plainWord = /^[a-zA-Z0-9_./:-]+$/;

const shellWord = (value: string) =>
  plainWord.test(value) ? value : "'" + value.replaceAll("'", "'\"'\"'") + "'";

// PowerShell reads a quoted first word as a string, not a command, unless it follows `&`.
const commandWord = (value: string, platform: NodeJS.Platform) =>
  platform === "win32" && !plainWord.test(value)
    ? "& '" + value.replace(/['\u2018-\u201b]/g, "$&$&") + "'"
    : shellWord(value);

/** `targetArgs` are the flags the command still needs; a bound launcher needs none. */
function agentDeviceQuickStart(
  device: DeviceSummary,
  targetArgs = agentDeviceTargetArgs(device),
  command = "agent-device",
  host:
    | { readonly kind: "eas" }
    | { readonly kind: "simlock"; readonly installDirectory?: string }
    | undefined,
  platform: NodeJS.Platform,
): string {
  const executable = commandWord(command, platform);
  const target = targetArgs.map(shellWord).join(" ");
  const run = (args: string) => [executable, args, target].filter(Boolean).join(" ");
  const platformNotes =
    host?.kind === "simlock"
      ? [
          device.physical
            ? "This is a real device leased from a Simlock pool (alpha in T3 Code). It is not wiped when the lease ends: Simlock removes apps that were not on it when it was enrolled (on an iPhone, not App Store or TestFlight apps) and leaves all other data, including keychain items, so call device_close with shutdown: true when you are done."
            : "This device is leased from a Simlock pool (alpha in T3 Code). The lease returns it to the pool, wiped, when it ends, so call device_close with shutdown: true when you are done. It starts with no apps installed.",
          host.installDirectory
            ? `agent-device accepts install for this lease only when run from ${host.installDirectory}.`
            : "",
        ]
          .filter(Boolean)
          .join(" ")
      : host?.kind === "eas"
        ? "This is an Expo Simulators session in the cloud. It bills the Expo account per minute until it stops, so call device_close with shutdown: true when you are done. It starts with no apps installed: install-from-source <url> installs a build from a URL (iOS needs a .tar.gz containing a .app), and install uploads one from this machine."
        : device.platform === "ios"
          ? "First use builds an XCTest runner and can take a couple of minutes; later commands are fast."
          : "The Android snapshot helper installs itself on first use.";
  return [
    `The user is watching ${device.name} (${device.version}) in the Device panel.`,
    target === ""
      ? `Drive it with ${executable}. It is bound to this device and session, so it needs no --platform, --udid, --serial, --config or --session flags. Use this exact path; login shells may reset PATH.`
      : `Drive it with ${executable}. Use this exact path; login shells may reset PATH. Always pass ${target}.`,
    // Screenshots and input need the session agent-device's open starts, and an iOS snapshot also
    // needs its app. device_open does not run open itself: on iOS that can start a minutes-long
    // XCTest runner build.
    "Every app launch, deep link, tap, text entry, alert, setting, screenshot and recording on this device goes through it. Run open <bundle-or-package-id> (apps lists them) before snapshots, CLI screenshots or input; it starts the session they need. Use device_screenshot just to look.",
    `  ${run("open <bundle-or-package-id> --relaunch")}  # restarts the app; Expo dev clients connect to their Metro, --metro-port <port> picks it`,
    `  ${run("open <bundle-or-package-id> <deep-link-url>")}`,
    `  ${run("snapshot -i")}  # accessibility tree with @eN refs`,
    // Refs are quoted because PowerShell reads a bare @e3 as a splat and passes no argument.
    `  ${run('press "@e3" --settle')}`,
    `  ${run('fill "@e5" "text" --settle')}`,
    `  ${run("alert accept")}`,
    `  ${run("settings appearance dark")}  # also text-size, permission grant <name>`,
    `  ${run("screenshot /tmp/shot.png")}  # ${device.platform === "ios" ? "iOS saves 1x points; add --pixel-density <n> (3 on most iPhones) for device resolution, " : ""}or call device_screenshot to look`,
    `  ${run("record start --scope device /tmp/run.mp4")}  # then record stop`,
    `  ${run("install <app> <path-to-.app-or-.apk>")}`,
    `Prefer snapshot refs over coordinates. Run ${executable} help <command> for flags and ${executable} help workflow for guides.`,
    DIRECT_TOOLS_NOTE,
    OWN_COMMAND_NOTE,
    ...(target === "" ? [BOUND_COMMAND_NOTE] : []),
    platformNotes,
  ].join("\n");
}

const DIRECT_TOOLS_NOTE =
  "Do not use simctl, idb, adb or ssh for those actions. They stay fine for builds, installs, code sync, Metro, port forwards, logs, test runners and what this command cannot do; come back to it for every UI action and screenshot so the user can watch.";
const OWN_COMMAND_NOTE =
  "Each device_open returns its own command; opening another device does not retarget this one.";
const BOUND_COMMAND_NOTE =
  "The command is removed when the device closes or T3 Code restarts. If it is missing, call device_open again.";

function sharedDeviceNotes(holders: ReadonlyArray<string>, inUseError: string): Array<string> {
  if (holders.length === 0) return [];
  return [
    holders.length === 1
      ? `Thread ${holders[0]} also has this device open and may be driving it. If a command fails with ${inUseError}, open another device from device_list or wait for that thread.`
      : `Threads ${holders.join(", ")} also have this device open and may be driving it. If a command fails with ${inUseError}, open another device from device_list or wait for those threads.`,
  ];
}

function argentClaimNote(
  outcome: ArgentClaimOutcome | null,
  holders: ReadonlyArray<string>,
  executable: string,
): string | null {
  if (outcome === null) return null;
  switch (outcome.status) {
    case "claimed":
      return [
        `This thread has claimed the device: other sessions' commands on it fail until ${ARGENT_CLAIM_IDLE_SECONDS} s after your last command, or until you run ${executable} release-device or device_close. Run ${executable} release-device before delegating work on this device to another thread.`,
        ...sharedDeviceNotes(holders, `"claimed by Argent session"`),
      ].join(" ");
    case "in-use":
      return [
        outcome.message,
        ...(holders.length > 0
          ? [
              `Threads with it open: ${holders.join(", ")}. Call device_open again once that thread is idle.`,
            ]
          : []),
        "In T3 Code, list-devices is device_list.",
      ].join(" ");
    case "failed":
      return null;
  }
}

const ARGENT_COMMANDS = [
  "list-apps",
  "launch-app --bundleId <bundle-or-package-id>  # restart-app relaunches it",
  "open-url --url <deep-link-url>",
  "describe  # element tree, system dialogs included; each element ends with its tap point @(x,y)",
  "gesture-tap --x 0.5 --y 0.9 --capture  # x and y from describe's @(x,y); --capture prints the settled screen",
  'fill --text "text"  # sets the focused field to this text: tap the field first',
  "settings-permissions --action grant --permission camera --bundleId <id>",
  "screenshot",
  "screen-recording-start  # then screen-recording-stop",
  "device-logs-start --grep <process>  # then device-logs",
  "reinstall-app --bundleId <id> --appPath <path-to-.app-or-.apk>  # uninstall-app removes",
];

function argentQuickStart(
  device: DeviceSummary,
  command: string,
  claim: ArgentClaimOutcome | null,
  holders: ReadonlyArray<string>,
  platform: NodeJS.Platform,
): string {
  const executable = commandWord(command, platform);
  const claimNote = argentClaimNote(claim, holders, executable);
  return [
    `The user is watching ${device.name} (${device.version}) in the Device panel.`,
    `Drive it with ${executable}, Argent's CLI bound to this device and session, so it needs no --udid. Use this exact path; login shells may reset PATH.`,
    ...(claimNote ? [claimNote] : []),
    "Every app launch, deep link, tap, text entry, system dialog, setting, screenshot and recording on this device goes through it. Use device_screenshot just to look.",
    ...ARGENT_COMMANDS.map((args) => `  ${executable} ${args}`),
    ...(device.platform === "ios" && !device.physical
      ? [
          `System alerts need Argent's accessibility setup, which it applies when it boots the simulator. If describe says it could not verify pre-boot accessibility settings, run ${executable} boot-device --force once; it restarts the simulator.`,
        ]
      : []),
    "Wait with await-ui-element instead of sleep, and run steps you know in advance in one run-sequence call. Object flags end in -json: --selector-json, --steps-json.",
    `Tap points go stale when the screen changes: run describe again. If describe says the screen is not ready, run it again. Run ${executable} <tool> --help for flags, and ${executable} tools to list every tool, such as system-settings, keyboard, gesture-swipe and button.`,
    DIRECT_TOOLS_NOTE,
    OWN_COMMAND_NOTE,
    BOUND_COMMAND_NOTE,
  ].join("\n");
}

const requireDeviceAccess = McpInvocationContext.requireThreadMcpCapability("device").pipe(
  Effect.mapError(
    () =>
      // oxlint-disable-next-line t3code/require-error-cause -- tool failure is encoded to the agent; this instruction replaces the capability denial
      new DeviceToolUnavailableError({
        reason:
          "Agent device access is turned off for this environment. Ask the user to turn on the Device hub and Agent device access in Settings > Integrations > Devices; it applies when the agent session next starts, such as in a new thread.",
      }),
  ),
);

const slicePrefix = (text: string, max: number) =>
  text.slice(0, splitsSurrogatePair(text, max) ? max - 1 : max);

export const resolveHostId = Effect.fn("handlers.resolveHostId")(function* (
  hosts: ReadonlyArray<DeviceHostSummary>,
  hostId: string | undefined,
): Effect.fn.Return<DeviceHostId | undefined, DeviceToolUnavailableError> {
  if (!hostId) return undefined;
  const exact = hosts.find((host) => host.id === hostId);
  if (exact) return exact.id;
  const labelMatches = hosts.filter((host) => host.label.toLowerCase() === hostId.toLowerCase());
  if (labelMatches.length === 1) return labelMatches[0]!.id;
  const candidates = labelMatches.length > 1 ? labelMatches : hosts;
  const listed = [
    ...candidates.slice(0, 10).map((host) => `${slicePrefix(host.label, 64)} (${host.id})`),
    ...(candidates.length > 10 ? [`${candidates.length - 10} more`] : []),
  ].join(", ");
  const selector = slicePrefix(hostId, 128);
  return yield* new DeviceToolUnavailableError({
    reason:
      labelMatches.length > 1
        ? `Several device hosts are named ${selector}; pass one id: ${listed}.`
        : `No device host ${selector}. Known hosts: ${listed || "none"}.`,
  });
});

const hostName = (host: { readonly id: DeviceHostId; readonly label?: string | undefined }) =>
  host.label === undefined ? `hostId ${host.id}` : `'${host.label}' (hostId ${host.id})`;

const mapLocateErrors = <A, R>(
  effect: Effect.Effect<
    A,
    | DeviceService.DeviceHostAmbiguousError
    | DeviceService.DeviceOnOtherHostError
    | DeviceService.DeviceListFailedError,
    R
  >,
) =>
  effect.pipe(
    Effect.catchTags({
      DeviceHostAmbiguousError: (error) =>
        Effect.fail(
          new DeviceToolUnavailableError({
            reason: `Device ${error.deviceId} is on more than one host: ${error.hosts.map(hostName).join(", ")}. Pass hostId.`,
          }),
        ),
      DeviceListFailedError: (error) =>
        Effect.fail(
          new DeviceToolUnavailableError({
            reason: `${error.message} Call device_list to retry.`,
          }),
        ),
      DeviceOnOtherHostError: (error) =>
        Effect.fail(
          new DeviceToolUnavailableError({
            reason: `Device ${error.deviceId} is not on ${hostName(error.host)}. It is on ${error.hosts.map(hostName).join(", ")}; pass that hostId.`,
          }),
        ),
    }),
  );

const failedHosts = <H extends { readonly id: DeviceHostId }>(
  state: { readonly hostStatuses: DeviceServiceState["hostStatuses"] },
  hosts: ReadonlyArray<H>,
) =>
  hosts.flatMap((host) => {
    const status = state.hostStatuses[host.id];
    return status?.status === "failed" && status.detail ? [{ host, detail: status.detail }] : [];
  });

const pickDevice = Effect.fn("handlers.pickDevice")(function* (
  state: {
    readonly hosts: ReadonlyArray<DeviceHostSummary>;
    readonly hostStatuses: DeviceServiceState["hostStatuses"];
    readonly devices: ReadonlyArray<DeviceSummary>;
  },
  input: {
    readonly deviceId?: DeviceId | undefined;
    readonly platform?: DevicePlatform | undefined;
    readonly hostId?: DeviceHostId | undefined;
  },
): Effect.fn.Return<DeviceSummary, DeviceToolUnavailableError, DeviceService.DeviceService> {
  if (input.deviceId !== undefined) {
    const { deviceId, hostId } = input;
    const devices = yield* DeviceService.DeviceService;
    const located = yield* devices.locateDevice({ deviceId, hostId }).pipe(mapLocateErrors);
    if (Option.isSome(located)) return located.value;
    const target =
      hostId === undefined
        ? undefined
        : (state.hosts.find((host) => host.id === hostId) ?? { id: hostId });
    const failures = failedHosts(state, target === undefined ? state.hosts : [target]).map(
      ({ host, detail }) => `${hostName(host)} failed to start: ${detail}`,
    );
    return yield* new DeviceToolUnavailableError({
      reason: [
        `No device ${deviceId} on ${target === undefined ? "any host" : hostName(target)}.`,
        ...failures,
        "Call device_list for current ids.",
      ].join(" "),
    });
  }
  const hostId = input.hostId ?? LOCAL_DEVICE_HOST_ID;
  const candidates = state.devices.filter(
    (device) =>
      device.hostId === hostId &&
      (input.platform === undefined || device.platform === input.platform),
  );
  if (candidates.length === 0) {
    const [failure] = failedHosts(state, [{ id: hostId }]);
    return yield* new DeviceToolUnavailableError({
      reason:
        failure !== undefined
          ? failure.detail
          : input.platform === undefined
            ? "No simulators or emulators were found. Call device_list to see why."
            : `No ${input.platform} devices were found on host ${hostId}. Call device_list to see why.`,
    });
  }
  const platforms = new Set(candidates.map((device) => device.platform));
  if (input.platform === undefined && platforms.size > 1) {
    return yield* new DeviceToolUnavailableError({
      reason: "Both iOS and Android devices are available; pass platform or deviceId.",
    });
  }
  return candidates.find((device) => device.booted) ?? candidates[0]!;
});

/**
 * agent-device refuses a device another session holds, and a thread keeps its session after its
 * run ends. Releases the claims of threads that are no longer running and returns the rest, which
 * may still be using it.
 */
const settleClaims = Effect.fn("handlers.settleClaims")(function* (opened: {
  readonly threadId: ThreadId;
  readonly hostId: DeviceHostId;
  readonly deviceId: DeviceId;
}) {
  const devices = yield* DeviceService.DeviceService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const holders: Array<string> = [];
  for (const claim of yield* devices.agentClaims(opened)) {
    let holder: string | undefined;
    // Read once the device lifecycle lock is held, so a holder that resumed while the release
    // queued for the lock keeps its session. An unreadable thread is treated as running.
    const idle = threads.getThreadShell(claim.threadId).pipe(
      Effect.option,
      Effect.map((shell) => {
        const thread = Option.getOrUndefined(shell);
        holder = thread ? `'${slicePrefix(thread.title, 64)}' (${thread.id})` : claim.threadId;
        return (
          Option.isSome(shell) &&
          (!thread ||
            // Work the thread resumes after keeps the device; a dev server left running does not.
            (thread.activeRunId === null &&
              !backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? [])))
        );
      }),
    );
    const released = yield* devices
      .releaseIdleClaim(claim, idle)
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not release an idle thread's device claim", { cause }).pipe(
            Effect.as(false),
          ),
        ),
      );
    // No holder means the claim had already retired before the check.
    if (!released && holder) holders.push(holder);
  }
  return holders;
});

const toolError = (error: DeviceError | DeviceToolUnavailableError) => error;

const handlers = {
  device_list: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireDeviceAccess;
      const devices = yield* DeviceService.DeviceService;
      const state = yield* devices.list;
      if (state.hostStatus === "disabled") {
        return yield* new DeviceToolUnavailableError({
          reason:
            "Device support is off. Ask the user to enable it in the Device panel before installing or starting device tools.",
        });
      }
      const hostId = yield* resolveHostId(state.hosts, input?.hostId);
      const open = state.sessions
        .filter(
          (session) =>
            session.threadId === scope.thread.threadId &&
            (hostId === undefined || session.hostId === hostId),
        )
        .map((session) => ({ hostId: session.hostId, deviceId: session.deviceId }));
      return {
        hostStatuses: Object.fromEntries(
          Object.entries(state.hostStatuses).filter(([id]) => !hostId || id === hostId),
        ),
        hosts: hostId ? state.hosts.filter((host) => host.id === hostId) : state.hosts,
        devices: hostId
          ? state.devices.filter((device) => device.hostId === hostId)
          : state.devices,
        open,
      };
    }).pipe(Effect.mapError(toolError)),
  ),
  device_open: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireDeviceAccess;
      const devices = yield* DeviceService.DeviceService;
      const state = yield* devices.list;
      if (state.hostStatus === "disabled") {
        return yield* new DeviceToolUnavailableError({
          reason:
            "Device support is off. Ask the user to enable it in the Device panel before installing or starting device tools.",
        });
      }
      const hostId = yield* resolveHostId(state.hosts, input.hostId);
      const target = yield* pickDevice(state, { ...input, hostId });
      // Resolve consent and agent connectivity before booting or registering a session.
      if (!(yield* devices.agentReadinessIfSupported(target.hostId))) {
        return yield* new DeviceToolUnavailableError({
          reason:
            "Agent device access requires enabled device support, agent access, and an available simulator platform on this host.",
        });
      }
      const session = yield* devices
        .open(
          {
            threadId: scope.thread.threadId,
            hostId: target.hostId,
            deviceId: target.id,
            platform: target.platform,
          },
          { workspaceRoot: yield* threadWorkspaceRoot(scope.thread.threadId) },
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "DeviceOperationError" && error.operation === "list"
              ? new DeviceToolUnavailableError({
                  reason: `${DeviceService.isDeviceListFailedError(error.cause) ? error.cause.message : error.message} Call device_list to retry.`,
                })
              : error,
          ),
        );
      const after = yield* devices.state;
      const device =
        after.devices.find(
          (candidate) => candidate.hostId === session.hostId && candidate.id === session.deviceId,
        ) ?? target;
      // Target the opened device: an Expo device and its agent-device daemon
      // exist only once its session runs, and Android ids change on boot.
      const opened = {
        threadId: scope.thread.threadId,
        hostId: session.hostId,
        deviceId: session.deviceId,
      };
      const holders = yield* settleClaims(opened);
      const agent = yield* devices.agentTarget(opened);
      const hostKind = after.hosts.find((host) => host.id === device.hostId)?.kind;
      const targetArgs = [
        ...(agent.agentDeviceId === null
          ? []
          : agentDeviceTargetArgs({ ...device, id: agent.agentDeviceId })),
        ...agent.args,
      ];
      const launcher = yield* devices.agentLauncher({
        ...opened,
        targetArgs,
        argent: agent.argent,
      });
      if (Option.isNone(launcher)) {
        return yield* new DeviceToolUnavailableError({
          reason:
            "The device was closed while device_open was preparing it. Call device_open again only if you still need it.",
        });
      }
      const command = launcher.value;
      if (agent.argent)
        return {
          device,
          agentDevice: { command, targetArgs, session: agent.session },
          quickStart: argentQuickStart(
            device,
            command,
            yield* devices.agentClaim(opened),
            holders,
            yield* HostProcess.Platform,
          ),
        };
      return {
        device,
        agentDevice: { command, targetArgs, session: agent.session },
        quickStart: [
          ...sharedDeviceNotes(holders, "DEVICE_IN_USE"),
          agentDeviceQuickStart(
            device,
            [],
            command,
            hostKind === "simlock"
              ? {
                  kind: "simlock",
                  ...(agent.installDirectory ? { installDirectory: agent.installDirectory } : {}),
                }
              : hostKind === "eas"
                ? { kind: "eas" }
                : undefined,
            yield* HostProcess.Platform,
          ),
        ].join("\n"),
      };
    }).pipe(Effect.mapError(toolError)),
  ),
  device_screenshot: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireDeviceAccess;
      const devices = yield* DeviceService.DeviceService;
      const threadId = scope.thread.threadId;
      const hostId =
        input.hostId === undefined
          ? undefined
          : yield* resolveHostId((yield* devices.state).hosts, input.hostId);
      const target =
        input.deviceId === undefined
          ? (yield* devices.sessionsForThread(threadId)).findLast(
              (session) => hostId === undefined || session.hostId === hostId,
            )
          : Option.getOrUndefined(
              yield* devices
                .locateSession({ threadId, deviceId: input.deviceId, hostId })
                .pipe(mapLocateErrors),
            );
      if (!target) {
        return yield* new DeviceToolUnavailableError({
          reason:
            input.deviceId === undefined
              ? "No device is open in this thread. Call device_open first."
              : `Device ${input.deviceId} is not open in this thread. Call device_open first.`,
        });
      }
      const shot = yield* devices.screenshot(target);
      return {
        device: shot.device,
        screenshot: {
          mimeType: "image/png" as const,
          data: Buffer.from(shot.png).toString("base64"),
          ...pngDimensions(shot.png),
        },
      };
    }).pipe(Effect.mapError(toolError)),
  ),
  device_close: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireDeviceAccess;
      const devices = yield* DeviceService.DeviceService;
      const deviceId = input.deviceId;
      const inputHostId =
        input.hostId === undefined
          ? undefined
          : yield* resolveHostId((yield* devices.state).hosts, input.hostId);
      const open =
        deviceId === undefined
          ? Option.none()
          : yield* devices
              .locateSession({ threadId: scope.thread.threadId, deviceId, hostId: inputHostId })
              .pipe(mapLocateErrors);
      const hostId = Option.isSome(open) ? open.value.hostId : inputHostId;
      yield* devices.close({
        threadId: scope.thread.threadId,
        ...(hostId === undefined ? {} : { hostId }),
        ...(deviceId === undefined ? {} : { deviceId }),
        ...(input.shutdown === undefined ? {} : { shutdown: input.shutdown }),
      });
      return {};
    }).pipe(Effect.mapError(toolError)),
  ),
} satisfies McpToolAccess.Handlers<typeof DeviceToolkit.tools>;

function pngDimensions(png: Uint8Array): { width: number; height: number } {
  if (png.length < 24) return { width: 0, height: 0 };
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const isPng =
    view.getUint32(0) === 0x89504e47 &&
    view.getUint32(4) === 0x0d0a1a0a &&
    view.getUint32(12) === 0x49484452;
  return isPng
    ? { width: view.getUint32(16), height: view.getUint32(20) }
    : { width: 0, height: 0 };
}

const { device_screenshot, ...standardHandlers } = handlers;

export const layerStandard = McpToolAccess.toLayer(DeviceStandardToolkit, standardHandlers);

export const layerScreenshot = McpToolAccess.toLayer(DeviceScreenshotToolkit, {
  device_screenshot,
});
