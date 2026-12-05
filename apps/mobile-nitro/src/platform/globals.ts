// Must load before any module that touches these globals. React Nitro's runtime has no `crypto`.
// Installs fetch and the other runtime globals; release builds do it only on this import.
import "nitro-ui-runtime";
import { randomUUID, t3Platform } from "./native.ts";
import {
  installPerfProbe,
  markPerf,
  markStartupPhase,
  setStartupTraceSink,
} from "./startupTrace.ts";

setStartupTraceSink(t3Platform());
installPerfProbe();
markPerf("js-start");
markStartupPhase("JavaScript globals installing");

/**
 * React Nitro's fetch, captured before anything else loads. The dev bundle is one unwrapped
 * script, so effect/http's top-level `fetch` export becomes `globalThis.fetch` when it loads.
 */
export const platformFetch: typeof globalThis.fetch = globalThis.fetch;

function getRandomValues<T extends ArrayBufferView | null>(array: T): T {
  if (array === null) return array;
  const random = new Uint8Array(t3Platform().randomBytes(array.byteLength));
  new Uint8Array(array.buffer, array.byteOffset, array.byteLength).set(random);
  return array;
}

// The web and Node accept a missing id in clearTimeout/clearInterval; React Nitro's timers throw,
// and shared client-runtime code clears timers it may never have set.
const nitroClearTimeout = globalThis.clearTimeout;
const nitroClearInterval = globalThis.clearInterval;
globalThis.clearTimeout = ((id?: Parameters<typeof clearTimeout>[0]) => {
  if (id !== undefined && id !== null) nitroClearTimeout(id);
}) as typeof clearTimeout;
globalThis.clearInterval = ((id?: Parameters<typeof clearInterval>[0]) => {
  if (id !== undefined && id !== null) nitroClearInterval(id);
}) as typeof clearInterval;

// Hermes here declares `crypto` as a non-configurable global holding undefined, so assign it.
if (globalThis.crypto === undefined) {
  (globalThis as { crypto: unknown }).crypto = { getRandomValues, randomUUID };
  if (globalThis.crypto === undefined) throw new Error("Could not install globalThis.crypto");
}

type FormDataValue = string | Blob;

/** String fields and blobs, enough for Effect's HttpApiClient checks and Nitro's multipart bodies. */
class NitroFormData {
  readonly #entries: Array<[string, FormDataValue]> = [];
  append(name: string, value: FormDataValue): void {
    this.#entries.push([name, value]);
  }
  set(name: string, value: FormDataValue): void {
    this.delete(name);
    this.append(name, value);
  }
  delete(name: string): void {
    for (let index = this.#entries.length - 1; index >= 0; index--) {
      if (this.#entries[index]![0] === name) this.#entries.splice(index, 1);
    }
  }
  get(name: string): FormDataValue | null {
    return this.#entries.find(([key]) => key === name)?.[1] ?? null;
  }
  getAll(name: string): Array<FormDataValue> {
    return this.#entries.filter(([key]) => key === name).map(([, value]) => value);
  }
  has(name: string): boolean {
    return this.#entries.some(([key]) => key === name);
  }
  forEach(callback: (value: FormDataValue, name: string, parent: NitroFormData) => void): void {
    for (const [name, value] of this.#entries) callback(value, name, this);
  }
  *entries(): IterableIterator<[string, FormDataValue]> {
    yield* this.#entries;
  }
  [Symbol.iterator]() {
    return this.entries();
  }
}

if (typeof globalThis.FormData === "undefined") {
  (globalThis as { FormData: unknown }).FormData = NitroFormData;
}
