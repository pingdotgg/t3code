import * as Schema from "effect/Schema";

import type { ProvisionStorage } from "./storage.ts";

export const FORGOTTEN_PROVISIONS_STORAGE_KEY = "t3code:forgotten-provisions:v1";
const decodeForgotten = Schema.decodeUnknownSync(Schema.Array(Schema.String));

/**
 * The deleted cloud machines this device stopped listing. A host keeps listing a deleted machine
 * as restorable until its grace ends, whoever asks, so hiding it is this device's own choice. The
 * ids are read from storage on each call, since the phone's storage fills after startup.
 */
export function createForgottenProvisionStore(storage: ProvisionStorage) {
  function ids(): ReadonlySet<string> {
    const raw = storage.getItem(FORGOTTEN_PROVISIONS_STORAGE_KEY);
    if (!raw) return new Set();
    try {
      return new Set(decodeForgotten(JSON.parse(raw)));
    } catch {
      return new Set();
    }
  }

  /** Records a machine's provision request as forgotten, and returns every forgotten one. */
  function forget(requestId: string): ReadonlySet<string> {
    const next = new Set(ids()).add(requestId);
    storage.setItem(FORGOTTEN_PROVISIONS_STORAGE_KEY, JSON.stringify([...next]));
    return next;
  }

  return { ids, forget };
}

export type ForgottenProvisionStore = ReturnType<typeof createForgottenProvisionStore>;
