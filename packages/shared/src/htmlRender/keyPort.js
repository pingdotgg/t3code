import { KEY_DOWN_METHOD, KEY_PORT_METHOD } from "./protocol.ts";

// The host cannot tell this script's window messages from the page's. Where this script runs before
// any of the page's, the port it hands over here is one the page never holds. The page can replace
// prototype methods and getters afterwards, so every one used later is kept from now.
export function reportCommandKeys() {
  const apply = Reflect.apply;
  const getter = (name) => Object.getOwnPropertyDescriptor(KeyboardEvent.prototype, name).get;
  const read = {
    key: getter("key"),
    code: getter("code"),
    metaKey: getter("metaKey"),
    ctrlKey: getter("ctrlKey"),
    shiftKey: getter("shiftKey"),
    altKey: getter("altKey"),
    repeat: getter("repeat"),
  };
  const { port1, port2 } = new MessageChannel();
  const post = port1.postMessage;
  window.parent.postMessage({ jsonrpc: "2.0", method: KEY_PORT_METHOD }, "*", [port2]);
  const report = (params) =>
    apply(post, port1, [{ jsonrpc: "2.0", method: KEY_DOWN_METHOD, params }]);
  window.addEventListener(
    "keydown",
    (event) => {
      if (!event.isTrusted || !apply(read.metaKey, event, [])) return;
      report({
        key: apply(read.key, event, []),
        code: apply(read.code, event, []),
        metaKey: true,
        ctrlKey: apply(read.ctrlKey, event, []),
        shiftKey: apply(read.shiftKey, event, []),
        altKey: apply(read.altKey, event, []),
        repeat: apply(read.repeat, event, []),
      });
    },
    true,
  );
  // A chord ends with Command, so an old key cannot confirm a later claim.
  window.addEventListener(
    "keyup",
    (event) => {
      if (event.isTrusted && apply(read.key, event, []) === "Meta") report(null);
    },
    true,
  );
}
