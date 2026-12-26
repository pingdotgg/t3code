import { KEY_DOWN_METHOD } from "./protocol.ts";
import { listenForUnhandledEscape } from "./unhandledEscape.js";

if (window.parent !== window) {
  listenForUnhandledEscape((event) => {
    window.parent.postMessage(
      {
        jsonrpc: "2.0",
        method: KEY_DOWN_METHOD,
        params: { key: event.key, code: event.code },
      },
      "*",
    );
  });
}
