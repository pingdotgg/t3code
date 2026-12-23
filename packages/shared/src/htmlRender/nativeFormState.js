import { keepFormState } from "./formState.js";

// Android injects this again when the page only moves to another fragment.
if (!window.t3FormKept) {
  window.t3FormKept = true;
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- React Native accepts a single serialized message.
  keepFormState((message) => window.ReactNativeWebView.postMessage(JSON.stringify(message)));
}
