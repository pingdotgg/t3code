import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import sharp from "sharp";

import desktop from "../../apps/desktop/package.json" with { type: "json" };
import {
  buildDesktopArtifactUnlocked,
  LINUX_ICON_SIZES,
  personalDesktopFeed,
  resolveDesktopBuildIconAssets,
  resolveDesktopProductName,
} from "../build-desktop-artifact.ts";
import { packageMac } from "./dmg.ts";
import { ReleaseError, run } from "./run.ts";

const decodeElectronChecksums = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

const png = (source: string, size: number) =>
  Effect.tryPromise({
    try: () => sharp(source).resize(size, size).png().toBuffer(),
    catch: () => new ReleaseError({ message: `Could not resize ${source} to ${size}px.` }),
  });

// ICNS stores a sequence of tagged, big-endian length-prefixed PNGs.
function iconChunk(tag: string, data: Buffer) {
  const header = Buffer.alloc(8);
  header.write(tag, "ascii");
  header.writeUInt32BE(data.length + header.length, 4);
  return Buffer.concat([header, data]);
}

const stageIcons = Effect.fn("release.stageIcons")(function* (
  root: string,
  version: string,
  resources: string,
  mac: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const assets = resolveDesktopBuildIconAssets(version);
  const source = path.join(root, mac ? assets.macIconPng : assets.linuxIconPng);
  if (!mac) {
    yield* fs.copyFile(source, path.join(resources, "icon.png"));
    yield* fs.makeDirectory(path.join(resources, "icons"));
    for (const size of LINUX_ICON_SIZES) {
      yield* fs.writeFile(
        path.join(resources, "icons", `${size}x${size}.png`),
        yield* png(source, size),
      );
    }
    return;
  }
  const entries: Buffer[] = [];
  for (const [code, size] of [
    ["icp4", 16],
    ["icp5", 32],
    ["icp6", 64],
    ["ic07", 128],
    ["ic08", 256],
    ["ic09", 512],
    ["ic10", 1024],
  ] as const) {
    const bytes = yield* png(source, size);
    if (size === 512) yield* fs.writeFile(path.join(resources, "icon.png"), bytes);
    entries.push(iconChunk(code, bytes));
  }
  yield* fs.writeFile(path.join(resources, "icon.icns"), iconChunk("icns", Buffer.concat(entries)));
});

const electronZip = Effect.fn("release.electronZip")(function* (
  root: string,
  cache: string,
  platform: string,
  arch: string,
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const name = `electron-v${desktop.dependencies.electron}-${platform}-${arch}.zip`;
  const zip = path.join(cache, "electron", name);
  if (!(yield* fs.exists(zip))) return undefined;
  const hashes = yield* decodeElectronChecksums(
    yield* fs.readFileString(path.join(root, "apps/desktop/node_modules/electron/checksums.json")),
  );
  const digest = yield* Digest.Digest;
  if ((yield* digest.digestHex(Digest.sha256, yield* fs.readFile(zip))) !== hashes[name]) {
    return yield* new ReleaseError({ message: `Invalid cached Electron checksum for ${zip}.` });
  }
  return zip;
}, Effect.provide(Digest.layerWebCrypto));

export const buildDesktop = Effect.fn("release.buildDesktop")(function* (input: {
  readonly root: string;
  readonly version: string;
  readonly output: string;
  readonly scratch: string;
  readonly cache: string;
  readonly log: string;
  readonly platform: "linux" | "mac" | "win";
  readonly arch: "x64" | "arm64";
  readonly resourceMonitor: string;
}) {
  const { root, version, output, scratch, log, platform, arch } = input;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const mac = platform === "mac";
  const linux = platform === "linux";
  const platformName = mac ? "darwin" : linux ? "linux" : "win32";
  const resources = path.join(scratch, "resources");
  const packaged = path.join(scratch, "packaged");
  const monitor = path.join(resources, "resource-monitor");
  yield* fs.makeDirectory(monitor, { recursive: true });
  yield* fs.copyFile(
    input.resourceMonitor,
    path.join(monitor, path.basename(input.resourceMonitor)),
  );
  const island = path.join(path.dirname(input.resourceMonitor), "ak-notch-island");
  const hasIsland = mac && (yield* fs.exists(island));
  const modifierPair = path.join(path.dirname(input.resourceMonitor), "t3-mac-modifier-pair");
  const hasModifierPair = mac && (yield* fs.exists(modifierPair));
  if (mac) {
    yield* fs.makeDirectory(path.join(resources, "apple-speech"));
    yield* fs.copyFile(
      path.join(path.dirname(input.resourceMonitor), "t3-apple-speech"),
      path.join(resources, "apple-speech/t3-apple-speech"),
    );
    if (hasModifierPair) {
      yield* fs.makeDirectory(path.join(resources, "mac-modifier-pair"));
      yield* fs.copyFile(
        modifierPair,
        path.join(resources, "mac-modifier-pair/t3-mac-modifier-pair"),
      );
    }
    if (hasIsland) {
      yield* fs.makeDirectory(path.join(resources, "notch-island"));
      yield* fs.copyFile(island, path.join(resources, "notch-island/ak-notch-island"));
    }
  }
  if (platform !== "win") yield* stageIcons(root, version, resources, mac);
  const zip = yield* electronZip(root, input.cache, platformName, arch);
  yield* buildDesktopArtifactUnlocked(
    {
      platform,
      arch,
      version,
      target: linux ? "AppImage" : mac ? "dir" : "nsis",
      outputDir: packaged,
      signed: false,
      skipBuild: true,
      verbose: false,
      keepStage: false,
      mockUpdates: false,
      mockUpdateServerPort: undefined,
      wslRuntime: undefined,
    },
    {
      scratch,
      resources,
      nativeTargetDir: path.join(input.cache, "native"),
      ...(zip ? { electronZip: zip } : {}),
    },
  );
  if (linux) {
    const found = (yield* fs.readDirectory(packaged)).filter((name) => name.endsWith(".AppImage"));
    if (found.length !== 1)
      return yield* new ReleaseError({ message: "Expected exactly one Linux AppImage." });
    const target = path.join(output, `AK-Code-${version}-x86_64.AppImage`);
    yield* fs.copyFile(path.join(packaged, found[0]!), target);
    yield* fs.chmod(target, 0o755);
    return target;
  }
  const product = resolveDesktopProductName(version);
  const cwd = path.join(packaged, mac ? (arch === "arm64" ? "mac-arm64" : "mac") : "win-unpacked");
  if (mac) {
    const app = `${product}.app`;
    const contents = path.join(cwd, app, "Contents");
    for (const member of [
      `MacOS/${product}`,
      "Resources/app.asar",
      "Resources/apple-speech/t3-apple-speech",
      ...(hasIsland ? ["Resources/notch-island/ak-notch-island"] : []),
      ...(hasModifierPair ? ["Resources/mac-modifier-pair/t3-mac-modifier-pair"] : []),
      "Resources/resource-monitor/t3-resource-monitor",
    ]) {
      yield* fs.stat(path.join(contents, member));
    }
    // electron-builder skips update metadata for the unpacked macOS target.
    yield* fs.writeFileString(
      path.join(contents, "Resources/app-update.yml"),
      yield* Schema.encodeEffect(fromYaml(Schema.Unknown))({
        ...personalDesktopFeed,
        updaterCacheDirName: "akcode-updater",
      }),
    );
    const env = yield* HostProcess.Environment;
    const certificate = env.T3_FORK_MACOS_P12;
    const passwordFile = env.T3_FORK_MACOS_P12_PASSWORD_FILE;
    const notaryKey = env.T3_FORK_MACOS_NOTARY_KEY_FILE;
    if (Boolean(certificate) !== Boolean(passwordFile) || (notaryKey && !certificate)) {
      return yield* new ReleaseError({
        message:
          "Signing and notarization require T3_FORK_MACOS_P12 and T3_FORK_MACOS_P12_PASSWORD_FILE.",
      });
    }
    const sign = Effect.fn("release.signMac")(function* (file: string, entitlements: string[]) {
      if (!certificate || !passwordFile) return;
      yield* run(
        "rcodesign",
        [
          "sign",
          "--p12-file",
          path.resolve(certificate),
          "--p12-password-file",
          path.resolve(passwordFile),
          "--for-notarization",
          ...entitlements,
          file,
        ],
        { cwd, log },
      );
      if (!notaryKey) return;
      const apiKey = ["--api-key-file", path.resolve(notaryKey)];
      const notaryLog = log + path.extname(file) + ".notary.log";
      const submitted = yield* run("rcodesign", ["notary-submit", ...apiKey, "--staple", file], {
        cwd,
        log: notaryLog,
      }).pipe(Effect.result);
      if (submitted._tag === "Success") return;

      // A dropped status request after upload must never retry the submission itself.
      const output = yield* fs.readFileString(notaryLog);
      const id = /created submission ID: ([0-9a-f-]{36})/u.exec(output)?.[1];
      if (!id || !output.includes("S3 upload completed successfully"))
        return yield* submitted.failure;
      const disconnected = (text: string) =>
        text
          .trimEnd()
          .endsWith(
            `error sending request for url (https://appstoreconnect.apple.com/notary/v2/submissions/${id})`,
          );
      if (!disconnected(output)) return yield* submitted.failure;
      for (let attempt = 1; ; attempt++) {
        yield* Effect.sleep("10 seconds");
        const waited = yield* run("rcodesign", ["notary-wait", ...apiKey, id], {
          cwd,
          log: notaryLog,
        }).pipe(Effect.result);
        if (waited._tag === "Success")
          return yield* run("rcodesign", ["staple", file], { cwd, log });
        if (attempt >= 5 || !disconnected(yield* fs.readFileString(notaryLog)))
          return yield* waited.failure;
      }
    });
    if (certificate) {
      const frameworks = path.join(contents, "Frameworks");
      const helpers = (yield* fs.readDirectory(frameworks)).filter((name) => name.endsWith(".app"));
      const plist = path.join(root, "scripts/fork/entitlements.mac.plist");
      const child = path.join(root, "scripts/fork/entitlements.helper.plist");
      yield* sign(app, [
        "--entitlements-xml-file",
        plist,
        ...helpers.flatMap((name) => [
          "--entitlements-xml-file",
          `Contents/Frameworks/${name}:${child}`,
        ]),
      ]);
    } else {
      yield* run("rcodesign", ["sign", app], { cwd, log });
    }
    yield* fs.stat(path.join(contents, "_CodeSignature/CodeResources"));
    const update = path.join(output, `AK-Code-${version}-mac-${arch}.zip`);
    yield* run("zip", ["-q", "-y", "-r", update, app], { cwd, log });
    yield* run("unzip", ["-tq", update], { cwd, log });
    // Staple the app before copying it into either the updater archive or the disk image.
    const [image, standalone] = yield* packageMac({
      ...input,
      app: path.join(cwd, app),
      resources,
    });
    yield* sign(image, []);
    return [image, standalone, update];
  }
  const file = path.join(output, `AK-Code-${version}-${platformName}-${arch}.zip`);
  yield* fs.stat(path.join(cwd, `${product}.exe`));
  yield* run("zip", ["-q", "-r", file, "."], { cwd, log });
  yield* run("unzip", ["-tq", file], { cwd, log });
  const installer = `AK-Code-${version}-${arch}.exe`;
  const target = path.join(output, installer);
  yield* fs.copyFile(path.join(packaged, installer), target);
  return [file, target];
});
