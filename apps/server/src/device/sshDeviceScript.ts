import { deviceToolMaintenanceScript } from "./deviceToolMaintenance.ts";
import { AGENT_DEVICE_VERSION, DEVICE_HUB_VERSION } from "./DeviceToolchain.ts";
import { rawAsset } from "../rawAsset.ts";

import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const SSH_START_FAILURE_MARKER = "t3-device-start-failure ";

const SshStartFailure = Schema.fromJsonString(
  Schema.Struct({
    reason: Schema.Literals([
      "symlink",
      "not_directory",
      "foreign_owner",
      "shared_writable",
      "permissions",
      "daemon_not_ready",
    ]),
    path: Schema.String,
    status: Schema.NullOr(Schema.Int),
  }),
);
const decodeSshStartFailure = Schema.decodeUnknownOption(SshStartFailure);

/** Maps the structured failure line `remoteDeviceScript` prints on start to a fixed message; other output is never shown. */
export const sshStartFailureMessage = (stderr: string): string | undefined => {
  const line = stderr.split(/\r?\n/u).find((entry) => entry.startsWith(SSH_START_FAILURE_MARKER));
  if (line === undefined) return undefined;
  const failure = Option.getOrUndefined(
    decodeSshStartFailure(line.slice(SSH_START_FAILURE_MARKER.length)),
  );
  if (!failure || failure.path.length > 1024 || /\p{Cc}/u.test(failure.path)) return undefined;
  const prefix = "Cannot prepare the device state directory: ";
  switch (failure.reason) {
    case "symlink":
      return `${prefix}${failure.path} is a symbolic link.`;
    case "not_directory":
      return `${prefix}${failure.path} is not a directory.`;
    case "foreign_owner":
      return `${prefix}${failure.path} is owned by another user.`;
    case "shared_writable":
      return `${prefix}${failure.path} is writable by group or others and is not owned by you.`;
    case "permissions":
      return `${prefix}could not create ${failure.path} or update its permissions.`;
    case "daemon_not_ready":
      return `The agent-device daemon did not become ready in ${failure.path}${
        failure.status === null ? "" : ` (exit status ${failure.status})`
      }.`;
  }
};

export const quoteRemoteArg = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`;

export const remoteDeviceEnvironment = `export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
if [ -z "$ANDROID_HOME" ]; then
  if [ -n "$ANDROID_SDK_ROOT" ]; then export ANDROID_HOME="$ANDROID_SDK_ROOT";
  elif [ -d "$HOME/Library/Android/sdk" ]; then export ANDROID_HOME="$HOME/Library/Android/sdk";
  elif [ -d "$HOME/Android/Sdk" ]; then export ANDROID_HOME="$HOME/Android/Sdk"; fi
fi
if [ -n "$ANDROID_HOME" ]; then export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$PATH"; fi
if [ -z "$JAVA_HOME" ] && ! java -version >/dev/null 2>&1; then
  for device_java_home in "$HOME/.local/opt/android-studio/jbr" /opt/android-studio/jbr /Applications/Android\\ Studio.app/Contents/jbr/Contents/Home "$HOME/Applications/Android Studio.app/Contents/jbr/Contents/Home"; do
    if [ -x "$device_java_home/bin/java" ]; then export JAVA_HOME="$device_java_home"; break; fi
  done
fi
if [ -n "$JAVA_HOME" ]; then export PATH="$JAVA_HOME/bin:$PATH"; fi
`;

const sshDeviceSource = rawAsset("device/sshDevice.raw.cjs");

/** Runs on the host and returns host-local paths. */
export const remoteDeviceScript = (
  owner: string,
  mode: "probe" | "start" | "agent-start" | "stop-agent" | "stop",
) =>
  `
const owner = ${JSON.stringify(owner)};
const mode = ${JSON.stringify(mode)};
const hubVersion = ${JSON.stringify(DEVICE_HUB_VERSION)};
const agentVersion = ${JSON.stringify(AGENT_DEVICE_VERSION)};
const startFailureMarker = ${JSON.stringify(SSH_START_FAILURE_MARKER)};
` +
  deviceToolMaintenanceScript +
  sshDeviceSource;
