import { KEY_DOWN_METHOD, KEY_PORT_METHOD } from "./protocol.ts";

// Runs before any script of the page. Everything used later is bound now, so the page cannot
// replace it, reach the port or change what a key press reports.
if (window.parent !== window) {
  const { port1, port2 } = new MessageChannel();
  const send = port1.postMessage.bind(port1);
  const listen = window.addEventListener.bind(window);
  const unlisten = window.removeEventListener.bind(window);
  const getter = (name) =>
    Function.prototype.call.bind(
      Object.getOwnPropertyDescriptor(KeyboardEvent.prototype, name).get,
    );
  const key = getter("key");
  const code = getter("code");
  const metaKey = getter("metaKey");
  const ctrlKey = getter("ctrlKey");
  const shiftKey = getter("shiftKey");
  const altKey = getter("altKey");
  const repeat = getter("repeat");

  const report = (event) => {
    // The page cannot redefine `isTrusted`.
    if (!event.isTrusted || !metaKey(event) || event.defaultPrevented) return;
    send({
      jsonrpc: "2.0",
      method: KEY_DOWN_METHOD,
      params: {
        key: key(event),
        code: code(event),
        metaKey: true,
        ctrlKey: ctrlKey(event),
        shiftKey: shiftKey(event),
        altKey: altKey(event),
        repeat: repeat(event),
      },
    });
  };
  listen(
    "keydown",
    () => {
      // Moves behind the page's own listeners, so a key the page handles is left to it.
      unlisten("keydown", report);
      listen("keydown", report);
    },
    true,
  );
  window.parent.postMessage({ jsonrpc: "2.0", method: KEY_PORT_METHOD }, "*", [port2]);
  document.currentScript?.remove();
}
