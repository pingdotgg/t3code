import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { makeLiveFetch } from "./makeLiveFetch";

const RELAY = "https://relay.example.test/v1/connect";
const TUNNEL = "https://box.tunnel.example.test/api";
const LAN = "http://192.168.1.20:3773/.well-known/t3/environment";

const answer = async () => new Response("ok");
const fail = async () => {
  throw new TypeError("Network request failed");
};
const send = vi.fn<typeof fetch>();
const dropIdle = vi.fn();
let liveFetch: typeof fetch;

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 });
  send.mockReset().mockImplementation(answer);
  dropIdle.mockReset();
  liveFetch = makeLiveFetch(dropIdle, send);
});

afterEach(() => {
  vi.useRealTimers();
});

it("keeps the connections of other hosts when a launch contacts each host for the first time", async () => {
  await liveFetch(RELAY);
  await liveFetch(TUNNEL);
  await liveFetch("http://100.64.0.1:3773/api");
  await liveFetch(RELAY);
  expect(dropIdle).not.toHaveBeenCalled();
});

it("keeps them while the saved address of a LAN that the phone has left stays silent", async () => {
  await liveFetch(LAN);
  vi.advanceTimersByTime(25_000);
  await liveFetch(RELAY);
  dropIdle.mockReset();

  send.mockImplementation((input) => (input === LAN ? fail() : answer()));
  // The LAN answered once, so the first request there may have met a dead connection.
  await expect(liveFetch(LAN)).rejects.toThrow();
  expect(dropIdle).toHaveBeenCalledTimes(1);
  for (let check = 0; check < 3; check += 1) {
    await expect(liveFetch(LAN)).rejects.toThrow();
    await liveFetch(RELAY);
  }
  expect(dropIdle).toHaveBeenCalledTimes(1);
});

it("sends no cookies unless the caller asks for them", async () => {
  await liveFetch(RELAY);
  await liveFetch(RELAY, { method: "POST", cache: "no-store" });
  await liveFetch(LAN, { credentials: "include" });
  await liveFetch(new Request(LAN, { credentials: "include" }));
  expect(send.mock.calls.map(([, init]) => init)).toEqual([
    { credentials: "omit" },
    { method: "POST", cache: "no-store", credentials: "omit" },
    { credentials: "include" },
    { credentials: "include" },
  ]);
});

it("uses a new connection after a pause", async () => {
  await liveFetch(RELAY);
  vi.advanceTimersByTime(21_000);
  await liveFetch(RELAY);
  expect(dropIdle).toHaveBeenCalledTimes(1);

  // A host not contacted before can share a connection that another host left unused.
  vi.advanceTimersByTime(21_000);
  await liveFetch(TUNNEL);
  expect(dropIdle).toHaveBeenCalledTimes(2);
});

it("does not take an answer from the LAN for a sign that a shared connection still works", async () => {
  await liveFetch(RELAY);
  vi.advanceTimersByTime(21_000);
  await liveFetch(LAN);
  await liveFetch("http://192.168.1.21:3773/api");
  expect(dropIdle).not.toHaveBeenCalled();

  await liveFetch(TUNNEL);
  expect(dropIdle).toHaveBeenCalledTimes(1);
  // That dropped the connections of every other host too.
  await liveFetch("https://other.tunnel.example.test/api");
  await liveFetch(RELAY);
  expect(dropIdle).toHaveBeenCalledTimes(1);
});

it("uses a new connection after a failure, as when the network changed", async () => {
  await liveFetch(RELAY);
  send.mockImplementation(fail);
  await expect(liveFetch(RELAY)).rejects.toThrow();
  await expect(liveFetch(RELAY)).rejects.toThrow();
  expect(dropIdle).toHaveBeenCalledTimes(1);
  // Another request can hold a dead HTTP/2 connection open, so each failure drops it again.
  send.mockImplementation(answer);
  await liveFetch(RELAY);
  expect(dropIdle).toHaveBeenCalledTimes(2);
  await liveFetch(RELAY);
  expect(dropIdle).toHaveBeenCalledTimes(2);
});

it("takes a request for stuck only when it was cancelled after a while", async () => {
  await liveFetch(RELAY);
  const cancelAfter = async (ms: number) => {
    const controller = new AbortController();
    send.mockImplementationOnce(async () => {
      vi.advanceTimersByTime(ms);
      controller.abort();
      throw controller.signal.reason;
    });
    await expect(liveFetch(RELAY, { signal: controller.signal })).rejects.toThrow();
  };
  await cancelAfter(200);
  await liveFetch(RELAY);
  expect(dropIdle).not.toHaveBeenCalled();

  await cancelAfter(2_500);
  await liveFetch(RELAY);
  expect(dropIdle).toHaveBeenCalledTimes(1);
});
