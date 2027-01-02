import { expect, it, vi } from "vite-plus/test";

import { withSearchParams } from "./url.ts";

const withUrl = (url: string, params: Readonly<Record<string, string | undefined>>) => {
  const parsed = new URL(url);
  for (const [name, value] of Object.entries(params)) {
    if (value === undefined) parsed.searchParams.delete(name);
    else parsed.searchParams.set(name, value);
  }
  return parsed.toString();
};

it.each([
  ["wss://host.test", { a: "1" }],
  ["wss://host.test:443/ws?", {}],
  ["ws://100.64.0.7:3773/ws?wsTicket=a.b-c_d&connectionMethod=relay", { wsTicket: "new", b: "2" }],
  ["wss://host.test/ws?a=1&b=2&a=3", { a: "new" }],
  ["wss://host.test/ws?a=1&b=2&a=3#part", { a: undefined, missing: undefined }],
  ["wss://host.test/ws?a=1", { a: undefined }],
  ["wss://host.test/ws?name=J%C3%BCrgen+M", { model: "iPhone 15 (Pro)~", labs: "a,b&c=d" }],
  // These go to URL itself.
  ["wss://HOST.test/a/../ws", { a: "1" }],
  ["ws://[::1]:3773/ws", { a: "1" }],
])("sets and deletes query parameters as URL does: %s %o", (url, params) => {
  expect(withSearchParams(url, params)).toBe(withUrl(url, params));
});

it("refuses an invalid address", () => {
  expect(() => withSearchParams("ws://host.test:65536/", { a: "1" })).toThrow();
});

it("does not use URL for an ordinary socket address", () => {
  const parse = vi.spyOn(globalThis, "URL").mockImplementation(() => {
    throw new Error("URL is slow on a phone.");
  });
  try {
    expect(
      withSearchParams("wss://machine.tail-net.ts.net:3773/ws?wsTicket=ticket", {
        clientDeviceModel: "iPhone 15 Pro",
        clientLabs: "a,b",
      }),
    ).toBe(
      "wss://machine.tail-net.ts.net:3773/ws?wsTicket=ticket&clientDeviceModel=iPhone+15+Pro&clientLabs=a%2Cb",
    );
  } finally {
    parse.mockRestore();
  }
});
