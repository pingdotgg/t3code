import { trackFormState } from "./formState.js";
import { FORM_STATE_GLOBAL } from "./protocol.ts";

// A native WebView loads the render as its top page, where the bootstrap's frame bridge stays off.
const restore = trackFormState((message) =>
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- React Native accepts a single serialized message.
  window.ReactNativeWebView.postMessage(JSON.stringify(message)),
);
restore(window[FORM_STATE_GLOBAL]);
delete window[FORM_STATE_GLOBAL];
