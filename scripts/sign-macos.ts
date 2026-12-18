import { sign as signApplication, type SignOptions } from "@electron/osx-sign";

// V8 bytecode blobs in server-compile-cache are extensionless binary data, not Mach-O executables.
// Signing them individually adds ~250 Apple timestamp round-trips; the outer .app seal already covers Resources/.
const SERVER_COMPILE_CACHE_RE = /[/\\]Contents[/\\]Resources[/\\]server-compile-cache[/\\]/;

export default async function sign(options: SignOptions): Promise<void> {
  const existingIgnore = options.ignore;
  const ignore = (filePath: string): boolean => {
    if (SERVER_COMPILE_CACHE_RE.test(filePath)) return true;
    if (!existingIgnore) return false;
    const entries = Array.isArray(existingIgnore) ? existingIgnore : [existingIgnore];
    return entries.some((entry) =>
      typeof entry === "function" ? entry(filePath) : filePath.includes(entry),
    );
  };
  await signApplication({ ...options, ignore, batchCodesignCalls: true });
}
