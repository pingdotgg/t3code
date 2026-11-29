import { sign as signApplication, type SignOptions } from "@electron/osx-sign";

export default async function sign(options: SignOptions): Promise<void> {
  const identity = process.env.T3CODE_MACOS_SIGNING_IDENTITY?.trim();
  if (!identity) {
    throw new Error("T3CODE_MACOS_SIGNING_IDENTITY must name the signing certificate's SHA-1.");
  }
  // osx-sign's lookup lists only trusted identities, so a self-signed certificate goes to codesign unvalidated.
  await signApplication({
    ...options,
    identity,
    identityValidation: false,
    batchCodesignCalls: true,
  });
}
