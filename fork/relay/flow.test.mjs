import * as NodeEvents from "node:events";
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { attach, Budget } from "./flow.mjs";

// A socket whose teardown method is recorded, so a test can tell a clean FIN
// (destroy) from a reset (resetAndDestroy) without a real TCP peer.
function fakeSocket() {
  const socket = new NodeEvents.EventEmitter();
  socket.readableLength = 0;
  socket.teardown = null;
  socket.destroy = () => {
    socket.teardown ??= "destroy";
  };
  socket.resetAndDestroy = () => {
    socket.teardown ??= "resetAndDestroy";
  };
  socket.read = () => null;
  socket.write = () => true;
  socket.end = () => {};
  return socket;
}

function attachWith(reason) {
  const socket = fakeSocket();
  const flow = attach({
    budget: new Budget(1),
    token: Buffer.from("t"),
    initiate: true,
    pendingSocket: socket,
  });
  flow.closed.catch(() => {});
  flow.close(reason);
  return socket;
}

test("a cut stream resets the local socket", () => {
  assert.equal(attachWith("relay error").teardown, "resetAndDestroy");
});

test("a stream both sides ended closes the local socket cleanly", () => {
  assert.equal(attachWith("both streams ended").teardown, "destroy");
});
