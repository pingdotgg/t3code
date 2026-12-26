import { KEY_DOWN_METHOD, KEY_PORT_METHOD } from "./protocol.ts";

// The server puts this ahead of the page's own markup. A page script can fake every other message
// and patch any prototype, so take what is needed now and answer only on a port the page never sees.
if (window.parent !== window) {
  const { port1, port2 } = new MessageChannel();
  const post = port1.postMessage.bind(port1);
  const reader = (name) =>
    Function.prototype.call.bind(
      Object.getOwnPropertyDescriptor(KeyboardEvent.prototype, name).get,
    );
  const key = reader("key");
  const code = reader("code");
  const metaKey = reader("metaKey");
  const ctrlKey = reader("ctrlKey");
  const shiftKey = reader("shiftKey");
  const altKey = reader("altKey");
  window.addEventListener(
    "keydown",
    (event) => {
      if (!event.isTrusted || !metaKey(event)) return;
      post({
        jsonrpc: "2.0",
        method: KEY_DOWN_METHOD,
        params: {
          key: key(event),
          code: code(event),
          metaKey: true,
          ctrlKey: ctrlKey(event),
          shiftKey: shiftKey(event),
          altKey: altKey(event),
        },
      });
    },
    true,
  );
  window.parent.postMessage({ jsonrpc: "2.0", method: KEY_PORT_METHOD }, "*", [port2]);
}
document.currentScript.remove();
