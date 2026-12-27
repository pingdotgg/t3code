import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import { requireOptionalNativeModule } from "expo";

interface NativeModule {
  takePrefetchedGetSync(url: string): string | null;
  takePrefetchedGet(url: string): Promise<string | null>;
}

// A dev client built before this module shipped has none, and fetches as before.
const native = requireOptionalNativeModule<NativeModule>("T3StartupNetwork");

const DESCRIPTOR_PATH = "/.well-known/t3/environment";

const toResponse = (body: string) =>
  new Response(body, { headers: { "content-type": "application/json" } });

/**
 * Any other plain HTTP address can belong to another machine after a network change, and this
 * answer decides whether a token is sent there, so it is read live. So is an address with a login
 * in it ("user:password@host"), because native code saves the URL unencrypted.
 */
function mayPrefetch(url: string): boolean {
  if (url.includes("@")) return false;
  const { protocol, hostname } = new URL(url);
  return protocol === "https:" || isLocalLoopbackHost(hostname);
}

/** Waits for `pending` the way `fetch` waits for a response: an aborted `signal` rejects first. */
function untilAborted<A>(pending: Promise<A>, signal: AbortSignal | null | undefined): Promise<A> {
  if (signal == null) return pending;
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function abortReason(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason;
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

/**
 * `fetch`, except that an environment descriptor GET the launch prefetch already sent is answered
 * from that response. Native hands each response out once, within 5 s of launch, and remembers
 * which descriptors this launch asked for so the next launch prefetches them.
 */
export const startupFetch: typeof fetch = (input, init) => {
  if (native === null) return fetch(input, init);
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const method = init?.method ?? (input instanceof Request ? input.method : "GET");
  if (method.toUpperCase() !== "GET" || !url.endsWith(DESCRIPTOR_PATH) || !mayPrefetch(url)) {
    return fetch(input, init);
  }
  const ready = native.takePrefetchedGetSync(url);
  if (ready !== null) return Promise.resolve(toResponse(ready));
  // The caller's timeout still applies while the launch request is in flight.
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  return untilAborted(native.takePrefetchedGet(url), signal).then((prefetched) =>
    prefetched === null ? fetch(input, init) : toResponse(prefetched),
  );
};
