import {
  DEVICE_TUNNEL_PROBE_URL,
  type DeviceTunnelProbeResult,
} from "@t3tools/client-runtime/connection";
import * as Effect from "effect/Effect";

const XHR_HEADERS_RECEIVED = 2;
const XHR_DONE = 4;

type ProbeXhr = Pick<
  XMLHttpRequest,
  | "readyState"
  | "status"
  | "onreadystatechange"
  | "onload"
  | "onerror"
  | "ontimeout"
  | "onabort"
  | "open"
  | "setRequestHeader"
  | "send"
  | "abort"
>;

/**
 * Probes Tailscale's local address over XHR instead of React Native's `fetch`, which waits for the
 * full response body. Any positive HTTP status at `HEADERS_RECEIVED` settles as `"answered"` and
 * aborts the body immediately.
 */
export function probeDeviceTunnel(
  createXhr: () => ProbeXhr = () => new XMLHttpRequest(),
  url: string = DEVICE_TUNNEL_PROBE_URL,
): Effect.Effect<DeviceTunnelProbeResult> {
  return Effect.callback<DeviceTunnelProbeResult>((resume) => {
    const xhr = createXhr();
    let settled = false;

    const detach = () => {
      xhr.onreadystatechange = null;
      xhr.onload = null;
      xhr.onerror = null;
      xhr.ontimeout = null;
      xhr.onabort = null;
    };

    const safeAbort = () => {
      try {
        xhr.abort();
      } catch {
        // Ignore abort errors once the probe is settled or interrupted.
      }
    };

    const finish = (result: DeviceTunnelProbeResult, abortBody: boolean) => {
      if (settled) return;
      settled = true;
      detach();
      if (abortBody) safeAbort();
      resume(Effect.succeed(result));
    };

    xhr.onreadystatechange = () => {
      if (xhr.readyState >= XHR_HEADERS_RECEIVED && xhr.status > 0) {
        finish("answered", xhr.readyState < XHR_DONE);
      }
    };
    xhr.onload = () => finish(xhr.status > 0 ? "answered" : "silent", false);
    xhr.onerror = () => finish("silent", false);
    xhr.ontimeout = () => finish("silent", false);
    xhr.onabort = () => finish("silent", false);

    try {
      xhr.open("GET", url, true);
      xhr.setRequestHeader("Cache-Control", "no-store");
      xhr.send();
    } catch {
      finish("silent", false);
      return;
    }

    return Effect.sync(() => {
      if (settled) return;
      settled = true;
      detach();
      safeAbort();
    });
  });
}
