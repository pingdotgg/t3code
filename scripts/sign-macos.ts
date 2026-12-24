// oxlint-disable effecttsgo/node-builtin-import -- electron-builder sign hook: a plain async function with no Effect runtime
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { sign as signApplication, type SignOptions } from "@electron/osx-sign";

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
  await signApplication({
    ...withSafariExtension(options, SAFARI_EXTENSION_ENTITLEMENTS),
    batchCodesignCalls: true,
  });
}
