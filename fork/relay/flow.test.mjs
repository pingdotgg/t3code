import * as NodeEvents from "node:events";
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert";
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

NodeTest.test("a cut stream resets the local socket", () => {
  NodeAssert.strict.equal(attachWith("relay error").teardown, "resetAndDestroy");
});

NodeTest.test("a stream both sides ended closes the local socket cleanly", () => {
  NodeAssert.strict.equal(attachWith("both streams ended").teardown, "destroy");
});
