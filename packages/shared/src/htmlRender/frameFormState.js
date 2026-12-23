import { trackFormState } from "./formState.js";
import { FORM_STATE_FRAME_NAME, FORM_STATE_RESTORE_METHOD } from "./protocol.ts";

// The server appends this to a page it serves into a frame, so pages published before it existed
// get it too. It runs only in a frame the host named: the bootstrap has removed the URL fragment by
// now, and other frames have no host that keeps what the reader types.
const host = window.parent;
if (host !== window && window.name === FORM_STATE_FRAME_NAME) {
  const restore = trackFormState((message) => host.postMessage(message, "*"));
  window.addEventListener("message", ({ source, data }) => {
    if (source === host && data?.jsonrpc === "2.0" && data.method === FORM_STATE_RESTORE_METHOD) {
      restore(data.params?.fields);
    }
  });
}
