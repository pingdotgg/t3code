import {
  sign as signApplication,
  type OptionsForFileOptions,
  type PerFileSignOptions,
  type SignOptions,
} from "@electron/osx-sign";

export function resolveMacSignOptions(
  options: SignOptions,
  env: NodeJS.ProcessEnv = process.env,
): SignOptions {
  if (env.T3CODE_DESKTOP_MAC_SELF_SIGNED !== "true") {
    return { ...options, batchCodesignCalls: true };
  }

  const baseOptionsForFile = options.optionsForFile;
  return {
    ...options,
    batchCodesignCalls: true,
    preAutoEntitlements: false,
    preEmbedProvisioningProfile: false,
    optionsForFile: (filePath: string, context: OptionsForFileOptions): PerFileSignOptions => ({
      ...(baseOptionsForFile ? baseOptionsForFile(filePath, context) : {}),
      hardenedRuntime: false,
      timestamp: "none",
    }),
  };
}

export default async function sign(options: SignOptions): Promise<void> {
  await signApplication(resolveMacSignOptions(options));
}
