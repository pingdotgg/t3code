// Run on the target OS and architecture after building the host and web client.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import { selectCliRuntimeExternalDependencies } from "../scripts/lib/cli-external-packages.ts";
import { selectDesktopRuntimeExternalDependencies } from "../scripts/lib/desktop-external-packages.ts";
import desktopManifest from "../apps/desktop/package.json" with { type: "json" };
import manifest from "../apps/server/package.json" with { type: "json" };

// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Node entry point runs outside the Effect host.
const platform = NodeOS.platform();
// oxlint-disable-next-line t3code/no-global-process-runtime -- Installers target the native Node executable included here.
const arch = NodeOS.arch();
const { join, dirname } = NodePath;
const root = dirname(import.meta.dirname);
const output = NodePath.resolve(process.argv[2] ?? "dist");
NodeFS.mkdirSync(output, { recursive: true });
const temp = NodeFS.mkdtempSync(join(NodeOS.tmpdir(), "kepler-build-"));
const stage = join(temp, "stage");
const mac = platform === "darwin";
const win = platform === "win32";
if (!mac && !win && platform !== "linux") throw new Error("Unsupported platform");
const app = mac
  ? join(stage, "Kepler.app", "Contents")
  : win
    ? stage
    : join(stage, "opt", "kepler");
const native = process.argv.includes("--electron");
if (native && platform !== "linux")
  throw new Error("Use the desktop artifact builder for macOS and Windows");
const bundle = native ? join(app, "resources/app") : mac ? join(app, "Resources") : app;
const server = join(root, "apps/server");
const version = native ? "0.3.1" : "0.2.1";
const name = "Kepler-" + version + "-" + platform + "-" + arch;
const run = (cmd, args) => NodeChildProcess.execFileSync(cmd, args, { stdio: "inherit" });
function write(path, body, mode = 0o644) {
  NodeFS.mkdirSync(dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, body, { mode });
}
function copy(src, dest) {
  NodeFS.cpSync(src, dest, {
    recursive: true,
    dereference: true,
    filter: (path) => {
      const match =
        /\/onnxruntime-node\/bin\/napi-v[0-9]+\/(linux|darwin|win32)(?:\/(x64|arm64))?$/u.exec(
          path.replaceAll("\\", "/"),
        );
      if (match && (match[1] !== platform || (match[2] && match[2] !== arch))) return false;
      return (
        !path.endsWith(".map") &&
        !["node_modules", ".git", ".vite"].includes(NodePath.basename(path))
      );
    },
  });
}
const installed = new Map();
function dependency(from, dest, name, optional) {
  let dir = from;
  while (!NodeFS.existsSync(join(dir, "node_modules", name, "package.json"))) {
    if (dir === dirname(dir)) {
      if (optional) return;
      throw new Error("Missing runtime package " + name);
    }
    dir = dirname(dir);
  }
  const src = NodeFS.realpathSync(join(dir, "node_modules", name));
  const top = join(bundle, "node_modules", name);
  const target =
    installed.has(top) && installed.get(top) !== src ? join(dest, "node_modules", name) : top;
  if (installed.get(target) === src) return;
  installed.set(target, src);
  copy(src, target);
  const pkg = JSON.parse(NodeFS.readFileSync(join(src, "package.json"), "utf8"));
  for (const key of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
    dependency(src, target, key, Boolean(pkg.optionalDependencies?.[key]));
  }
}
try {
  copy(join(server, "dist"), join(bundle, "apps/server/dist"));
  copy(join(root, "apps/web/dist"), join(bundle, "apps/server/dist/client"));
  for (const file of [
    "kepler/chat.mjs",
    "kepler/agents.mjs",
    "kepler/catalog.mjs",
    "kepler/study.mjs",
    "kepler/workflows/read.mjs",
    "LICENSE",
    "docs/user/open-source-licenses.md",
  ]) {
    copy(join(root, file), join(bundle, file));
  }
  if (native) {
    const desktop = join(root, "apps/desktop");
    copy(join(desktop, "node_modules/electron/dist"), app);
    NodeFS.renameSync(join(app, "electron"), join(app, "kepler"));
    NodeFS.chmodSync(join(app, "chrome-sandbox"), 0o4755);
    copy(join(desktop, "dist-electron"), join(bundle, "apps/desktop/dist-electron"));
    copy(join(root, "kepler/icon.png"), join(app, "resources/icon.png"));
    copy(join(root, "kepler/icon.png"), join(bundle, "apps/desktop/prod-resources/icon.png"));
    copy(join(root, "kepler/electron.cjs"), join(bundle, "electron.cjs"));
    write(
      join(bundle, "package.json"),
      JSON.stringify({
        name: "kepler-research",
        productName: "Kepler",
        version,
        main: "electron.cjs",
      }),
    );
    for (const key of Object.keys(
      selectDesktopRuntimeExternalDependencies(desktopManifest.dependencies),
    )) {
      dependency(desktop, bundle, key, false);
    }
  } else {
    copy(process.execPath, join(bundle, win ? "node.exe" : "node"));
    copy(
      process.env.KEPLER_NODE_LICENSE ||
        join(dirname(process.execPath), win ? "LICENSE" : "../LICENSE"),
      join(bundle, "NODE-LICENSE"),
    );
  }
  for (const key of Object.keys(selectCliRuntimeExternalDependencies(manifest.dependencies))) {
    dependency(server, bundle, key, false);
  }
  if (mac) {
    write(
      join(app, "Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleName</key><string>Kepler</string>
<key>CFBundleIdentifier</key><string>com.kaventures.kepler</string>
<key>CFBundleExecutable</key><string>Kepler</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>${version}</string>
</dict></plist>`,
    );
    write(
      join(app, "MacOS/Kepler"),
      `#!/bin/sh
cd "$(dirname "$0")/../Resources" || exit 1
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin"
exec ./node kepler/chat.mjs --desktop
`,
      0o755,
    );
    write(
      join(app, "MacOS/Stop Kepler.command"),
      `#!/bin/sh
cd "$(dirname "$0")/../Resources" || exit 1
exec ./node kepler/chat.mjs --stop
`,
      0o755,
    );
    run("pkgbuild", [
      "--root",
      stage,
      "--install-location",
      "/Applications",
      "--identifier",
      "com.kaventures.kepler",
      "--version",
      version,
      join(output, name + ".pkg"),
    ]);
  } else if (win) {
    const script = join(temp, "install.nsi");
    write(
      script,
      String.raw`Unicode True
Name "Kepler"
OutFile "${join(output, name + ".exe")}"
RequestExecutionLevel user
InstallDir "$LOCALAPPDATA\Programs\Kepler"
Page instfiles
Section
SetOutPath "$INSTDIR"
File /r "${stage}\*"
WriteUninstaller "$INSTDIR\Uninstall.exe"
CreateShortcut "$SMPROGRAMS\Kepler.lnk" "$INSTDIR\node.exe" ' "$INSTDIR\kepler\chat.mjs" --desktop' "" 0 SW_SHOWMINIMIZED
CreateShortcut "$SMPROGRAMS\Stop Kepler.lnk" "$INSTDIR\node.exe" ' "$INSTDIR\kepler\chat.mjs" --stop' "" 0 SW_SHOWMINIMIZED
SectionEnd
Section "Uninstall"
Delete "$SMPROGRAMS\Stop Kepler.lnk"
Delete "$SMPROGRAMS\Kepler.lnk"
RMDir /r "$INSTDIR\apps"
RMDir /r "$INSTDIR\kepler"
RMDir /r "$INSTDIR\node_modules"
RMDir /r "$INSTDIR\docs"
Delete "$INSTDIR\LICENSE"
Delete "$INSTDIR\NODE-LICENSE"
Delete "$INSTDIR\node.exe"
Delete "$INSTDIR\Uninstall.exe"
RMDir "$INSTDIR"
SectionEnd
`,
    );
    run("makensis", [script]);
  } else {
    const debianArch = { x64: "amd64", arm64: "arm64" }[arch];
    if (!debianArch) throw new Error("Unsupported Debian architecture");
    write(
      join(stage, "DEBIAN/control"),
      `Package: ${native ? "kepler-research-desktop" : "kepler-research"}
${native ? "Conflicts: kepler-research\nReplaces: kepler-research" : "Section: science"}
Version: ${version}
Architecture: ${debianArch}
Maintainer: KAVentures
Depends: xdg-utils, libc6, libstdc++6${native ? ", libgtk-3-0t64 | libgtk-3-0, libnss3, libgbm1, libasound2t64 | libasound2, libxss1, libxtst6, libnotify4, libsecret-1-0, libatk-bridge2.0-0t64 | libatk-bridge2.0-0" : ""}
Description: Kepler local research workspace
`,
    );
    write(
      join(
        stage,
        native
          ? "usr/share/applications/kepler-research.desktop"
          : "usr/share/applications/kepler.desktop",
      ),
      `[Desktop Entry]
Type=Application
Name=Kepler
Comment=Research with multiple AI assistants
Exec=${native ? "/opt/kepler/kepler" : "/opt/kepler/node /opt/kepler/kepler/chat.mjs --desktop"}
Icon=${native ? "/opt/kepler/resources/icon.png" : "/opt/kepler/apps/server/dist/client/kepler.svg"}
Categories=Science;Education;
Terminal=false
`,
    );
    if (!native)
      write(
        join(stage, "usr/share/applications/kepler-stop.desktop"),
        `[Desktop Entry]
Type=Application
Name=Stop Kepler
Comment=Stop the local research host and interrupt running work
Exec=/opt/kepler/node /opt/kepler/kepler/chat.mjs --stop
Icon=/opt/kepler/apps/server/dist/client/kepler.svg
Categories=Science;Education;
Terminal=false
`,
      );
    run("dpkg-deb", [
      "--build",
      "--root-owner-group",
      native ? "-Zgzip" : "-Zxz",
      "-z3",
      "--threads-max=2",
      stage,
      join(output, name + ".deb"),
    ]);
  }
} finally {
  NodeFS.rmSync(temp, { recursive: true, force: true });
}
