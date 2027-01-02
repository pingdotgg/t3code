// oxlint-disable effecttsgo/node-builtin-import -- osx-sign calls `ignore` synchronously.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { sign as signApplication, type SignOptions } from "@electron/osx-sign";

const DATA_DIRECTORIES = [
  "/Contents/Resources/server-compile-cache/",
  "/Contents/Resources/app.asar.unpacked/apps/server/dist/client/assets/",
];

// Thin and universal Mach-O magic numbers in either byte order.
const MACH_O_MAGICS = new Set([
  0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca,
]);

function isMachO(file: string): boolean {
  const descriptor = NodeFS.openSync(file, "r");
  try {
    const magic = Buffer.alloc(4);
    return (
      NodeFS.readSync(descriptor, magic, 0, 4, 0) === 4 && MACH_O_MAGICS.has(magic.readUInt32BE())
    );
  } finally {
    NodeFS.closeSync(descriptor);
  }
}

// osx-sign gives every binary-looking file its own timestamped signature. The app's signature
// already seals its resources, so hundreds of data files only cost about 35s per build.
function isSealedDataFile(file: string): boolean {
  return DATA_DIRECTORIES.some((directory) => file.includes(directory)) && !isMachO(file);
}

export const SAFARI_EXTENSION_BUNDLE = "T3SafariExtension.appex";
const SAFARI_EXTENSION_ENTITLEMENTS = NodePath.resolve(
  import.meta.dirname,
  "../native/safari-extension/T3SafariExtension.entitlements",
);

/**
 * electron-builder skips everything under Contents/PlugIns, expecting it signed already. The
 * Safari extension is signed here instead, with its own sandbox entitlements: its executable,
 * then the bundle, before the app that contains it (osx-sign signs deepest paths first).
 */
export function withSafariExtension(options: SignOptions, entitlements: string): SignOptions {
  const extension = NodePath.join(options.app, "Contents", "PlugIns", SAFARI_EXTENSION_BUNDLE);
  if (!NodeFS.existsSync(extension)) return options;
  const executable = NodePath.join(extension, "Contents", "MacOS", "T3SafariExtension");
  const signsAsExtension = (file: string) => file === extension || file === executable;
  const ignoreRules = options.ignore === undefined ? [] : [options.ignore].flat();
  return {
    ...options,
    binaries: [...(options.binaries ?? []), extension],
    // The extension's web files are sealed by its bundle signature, not signed one by one.
    ignore: (file) =>
      signsAsExtension(file)
        ? false
        : file.startsWith(`${extension}${NodePath.sep}`) ||
          ignoreRules.some((rule) =>
            typeof rule === "function" ? rule(file) : file.match(rule) !== null,
          ),
    optionsForFile: (file, context) => {
      const base = options.optionsForFile?.(file, context) ?? {};
      return signsAsExtension(file) ? { ...base, entitlements } : base;
    },
  };
}

export default async function sign(options: SignOptions): Promise<void> {
  const signOptions = withSafariExtension(options, SAFARI_EXTENSION_ENTITLEMENTS);
  const { ignore } = signOptions;
  await signApplication({
    ...signOptions,
    batchCodesignCalls: true,
    ignore: (file) =>
      isSealedDataFile(file) ||
      (typeof ignore === "function"
        ? ignore(file)
        : [ignore ?? []].flat().some((pattern) => file.match(pattern) !== null)),
  });
}
