/**
 * The slot's default: no extension. A build with `TRUCODE_EXTENSION_DIR` set resolves
 * `@t3tools/extension/*` to that directory instead; see docs/internals/18_extension-slot.md.
 */
import type { ExtensionContracts } from "@t3tools/extension-api";

export const extensionContracts: ExtensionContracts | null = null;
