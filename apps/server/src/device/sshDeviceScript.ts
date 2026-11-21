import { deviceToolMaintenanceScript } from "./deviceToolMaintenance.ts";
import { AGENT_DEVICE_VERSION, DEVICE_HUB_VERSION } from "./DeviceToolchain.ts";
import { rawAsset } from "../rawAsset.ts";

export const quoteRemoteArg = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`;

export const NODE_MINIMUM = "22.12";
export const SYMLINK_HINT = "Windows SSH account needs symbolic-link permission or Developer Mode.";
const [nodeMajor, nodeMinor] = NODE_MINIMUM.split(".");
// Shared by the SSH shell setup and the remote script, so it must not contain single quotes.
const nodeSupported = `((version) => { const [major, minor] = version.split(".").map(Number); return major > ${nodeMajor} || (major === ${nodeMajor} && minor >= ${nodeMinor}); })`;
// Shells drop NUL, and Git for Windows sh drops CR, while reading script source.
const printfEscaped = (value: string) =>
  value.replaceAll("\\", "\\\\").replaceAll("\r", "\\0015").replaceAll("\0", "\\0000");
export const remoteDeviceCommand = (script: string, stdin?: string) => ({
  remoteCommandArgs: ["sh", "-s"],
  stdin:
    remoteDeviceEnvironment +
    (stdin === undefined
      ? `${script} </dev/null\n`
      : `printf %b ${quoteRemoteArg(printfEscaped(stdin))} | { ${script}; }\n`),
});

export const remoteDeviceEnvironment = `export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'
device_common_path="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin"
export PATH="$PATH:$device_common_path"
node -e 'process.exit(${nodeSupported}(process.versions.node) ? 0 : 1)' </dev/null 2>/dev/null || export PATH="$device_common_path:$PATH"
if [ -z "$ANDROID_HOME" ]; then
  if [ -n "$ANDROID_SDK_ROOT" ]; then export ANDROID_HOME="$ANDROID_SDK_ROOT";
  elif [ -d "$HOME/Library/Android/sdk" ]; then export ANDROID_HOME="$HOME/Library/Android/sdk";
  elif [ -d "$HOME/Android/Sdk" ]; then export ANDROID_HOME="$HOME/Android/Sdk"; fi
fi
# A drive colon splits sh's PATH. Native Node still needs the original home variables.
device_path_dir() {
  device_dir="$1"
  case "$1" in
    [A-Za-z]:*) device_dir="$(cygpath -u -- "$1" 2>/dev/null)" || device_dir="$1" ;;
  esac
}
if [ -n "$ANDROID_HOME" ]; then
  device_path_dir "$ANDROID_HOME"
  export PATH="$device_dir/platform-tools:$device_dir/emulator:$PATH"
fi
if [ -z "$JAVA_HOME" ] && ! java -version >/dev/null 2>&1; then
  for device_java_home in "$HOME/.local/opt/android-studio/jbr" /opt/android-studio/jbr /Applications/Android\\ Studio.app/Contents/jbr/Contents/Home "$HOME/Applications/Android Studio.app/Contents/jbr/Contents/Home"; do
    if [ -x "$device_java_home/bin/java" ]; then export JAVA_HOME="$device_java_home"; break; fi
  done
fi
if [ -n "$JAVA_HOME" ]; then
  device_path_dir "$JAVA_HOME"
  export PATH="$device_dir/bin:$PATH"
fi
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
const nodeSupported = ${nodeSupported};
const nodeMinimum = ${JSON.stringify(NODE_MINIMUM)};
const symlinkHint = ${JSON.stringify(SYMLINK_HINT)};
` +
  deviceToolMaintenanceScript +
  sshDeviceSource;
