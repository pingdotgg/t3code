import * as SecureStore from "expo-secure-store";

export const CONNECTION_CATALOG_KEY = "t3code.connection-catalog.v1";
export const DPOP_PROOF_KEY_STORAGE_KEY = "t3code.cloud.dpop-proof-key";

const launchReads = new Map<string, Promise<string | null>>();

/**
 * Starts the keychain reads that every launch needs, so that they run on native threads while JS
 * loads the modules that use them. Import nothing here that is slow to load.
 */
export function startLaunchReads(): void {
  for (const key of [CONNECTION_CATALOG_KEY, DPOP_PROOF_KEY_STORAGE_KEY]) {
    const read = SecureStore.getItemAsync(key);
    read.catch(() => undefined);
    launchReads.set(key, read);
  }
}

/**
 * The first read of a key takes what the launch read. That counts only when it found something:
 * iOS can start the app while the device is locked, where the keychain does not answer yet.
 */
export async function readSecureItem(key: string): Promise<string | null> {
  const launchRead = launchReads.get(key);
  launchReads.delete(key);
  const value = await launchRead?.catch(() => null);
  return value ?? SecureStore.getItemAsync(key);
}
