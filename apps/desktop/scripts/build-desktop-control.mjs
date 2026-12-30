import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

// oxlint-disable-next-line t3code/no-global-process-runtime -- The Swift compiler targets the actual host; this script has no Effect runtime.
const hostArch = process.arch;
// oxlint-disable-next-line t3code/no-global-process-runtime -- AppKit and ScreenCaptureKit exist only in the macOS SDK.
const hostPlatform = process.platform;

const { values } = NodeUtil.parseArgs({
  options: { output: { type: "string" }, arch: { type: "string", default: hostArch } },
});
// Packaging passes --output and must not ship without the helper; dev builds only lose desktop control.
const required = values.output !== undefined;

if (hostPlatform !== "darwin") {
  if (required) throw new Error("The desktop control helper can only be built on macOS.");
} else {
  const targets = { arm64: ["arm64"], x64: ["x86_64"], universal: ["arm64", "x86_64"] }[
    values.arch
  ];
  if (targets === undefined) throw new Error(`Unsupported macOS architecture: ${values.arch}`);
  const root = NodeURL.fileURLToPath(new URL("../../../native/desktop-control/", import.meta.url));
  const sources = [
    "DesktopControl.swift",
    "StopSignal.swift",
    "RequestLines.swift",
    "PointerLease.swift",
    "PointerEngine.swift",
    "CaptureEngine.swift",
    "FrameTiling.swift",
    "CursorEngine.swift",
    "CursorStyle.swift",
    "CursorSprites.swift",
    "NamedPointerSprite.swift",
    "InkEngine.swift",
    "BlossomView.swift",
    "ConfirmPill.swift",
    "ReaderPanel.swift",
    "ReplyPlayer.swift",
    "SpokenTurn.swift",
    "Launcher.swift",
    "SessionPill.swift",
    "ControlKeyGesture.swift",
    "ScreenLock.swift",
    "ScreenLockPill.swift",
    "SessionPillMark.swift",
    "SpeechRelay.swift",
    "VoiceEndpointing.swift",
    "LiveVoiceAudio.swift",
    "LiveVoiceClient.swift",
    "TandemCall.swift",
    "TandemCallFormat.swift",
    "TandemCallHearing.swift",
    "TandemCallPill.swift",
    "TandemGeometry.swift",
    "TandemCards.swift",
    "TandemCardPanel.swift",
    "TandemCardPlacement.swift",
    "TandemWindowWatch.swift",
    "TandemBrowserTabs.swift",
    "AccessibilityEngine.swift",
  ].map((file) => NodePath.resolve(root, file));
  // Embedded so the bare helper has a bundle identity; macOS shows menu bar items only for those.
  const infoPlist = NodePath.resolve(root, "Info.plist");
  const output =
    values.output ?? NodePath.resolve(root, "build", values.arch, "t3-desktop-control");
  let current = false;
  try {
    current =
      NodeFS.statSync(output).mtimeMs >=
      Math.max(
        ...sources.map((source) => NodeFS.statSync(source).mtimeMs),
        NodeFS.statSync(NodeURL.fileURLToPath(import.meta.url)).mtimeMs,
        NodeFS.statSync(infoPlist).mtimeMs,
      );
  } catch {}
  if (!current) {
    NodeFS.mkdirSync(NodePath.dirname(output), { recursive: true });
    const temporary = `${output}.${process.pid}.tmp`;
    const slices = targets.map((target) => `${temporary}.${target}`);
    try {
      targets.forEach((target, index) =>
        NodeChildProcess.execFileSync(
          "xcrun",
          [
            "swiftc",
            "-O",
            "-swift-version",
            "5",
            "-parse-as-library",
            "-target",
            `${target}-apple-macos26.0`,
            ...sources,
            "-Xlinker",
            "-sectcreate",
            "-Xlinker",
            "__TEXT",
            "-Xlinker",
            "__info_plist",
            "-Xlinker",
            infoPlist,
            "-o",
            slices[index],
          ],
          { stdio: "inherit" },
        ),
      );
      NodeChildProcess.execFileSync("xcrun", ["lipo", "-create", ...slices, "-output", temporary], {
        stdio: "inherit",
      });
      NodeFS.renameSync(temporary, output);
    } catch (cause) {
      if (required)
        throw new Error("Building the desktop control helper requires Xcode 26 or later.", {
          cause,
        });
      console.warn(
        "Skipping the desktop control helper (needs Xcode 26 or later); desktop control is unavailable in this build.",
      );
    } finally {
      for (const file of [temporary, ...slices]) NodeFS.rmSync(file, { force: true });
    }
  }
}
