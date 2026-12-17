// Desktop CSP forbids the JavaScript evaluation used by heic-to/next.
import decoderUrl from "heic-to/csp?url";

// Loading the emitted asset at runtime keeps one decoder per session across workers.
export function loadHeicDecoder(): Promise<typeof import("heic-to/csp")> {
  return import(/* @vite-ignore */ /* rspackIgnore: true */ decoderUrl);
}
