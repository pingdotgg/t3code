import { trackFormState } from "./formState.js";
import { FORM_STATE_GLOBAL } from "./protocol.ts";

// A native WebView loads the render as its top page, where no host frame exists to post to.
// Android runs an injected script again after each in-page navigation: a second run would put the
// fields saved at mount over what the reader has typed since.
const saved = window[FORM_STATE_GLOBAL];
if (saved !== true) {
  window[FORM_STATE_GLOBAL] = true;
  const restore = trackFormState((message) =>
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- React Native accepts a single serialized message.
    window.ReactNativeWebView.postMessage(JSON.stringify(message)),
  );
  restore(saved);
}
