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

it("sets and deletes query parameters exactly as URL does", () => {
  const urls = [
    "wss://host.test",
    "wss://host.test/",
    "wss://host.test/ws?",
    "wss://host.test:443/ws",
    "ws://host.test:80/ws",
    "ws://host.test:443/ws",
    "ws://100.64.0.7:3773/base/ws?wsTicket=a.b-c_d&connectionMethod=relay",
    "wss://host.test/ws?a=1&b=2&a=3&a",
    "wss://host.test/ws?a&&=x&b==&c=%20%2B+%2f%7E~!'()*",
    "wss://host.test/ws?name=J%C3%BCrgen&emoji=%F0%9F%98%80&b=%00",
    "wss://host.test/ws?a=1#part?a=2&b",
    "wss://host.test/ws#",
    "wss://host.test/w$s;v=1/(x)?b={|}",
    // These go to URL itself.
    "wss://host.test/ws?a=%zz&b=%ff",
    "wss://host.test/ws?a=ü&b='\"<>",
    "wss://host.test/ws?a=1# x",
    "wss://host.test/a/../ws",
    "wss://host.test/a/%2e%2e/ws",
    "wss://HOST.test/ws",
    "wss://user:secret@host.test/ws",
    "ws://[::1]:3773/ws",
    "ws://127.1/ws",
    " wss://host.test/ws",
    "https://host.test/ws?a=1",
  ];
  const changes: ReadonlyArray<Readonly<Record<string, string | undefined>>> = [
    {},
    { a: "new" },
    { a: undefined },
    { a: undefined, b: undefined },
    { b: "a b+c,d/e:f?g#h&i=j%k", z: "~!'()*-._" },
    { b: "Jürgen 😀", "na me": "", "": "x" },
    { b: "half \ud800 pair" },
    { __proto__x: "1", toString: "2" },
  ];
  for (const url of urls) {
    for (const params of changes) {
      expect(withSearchParams(url, params), `${url} ${JSON.stringify(params)}`).toBe(
        withUrl(url, params),
      );
    }
  }
  for (const invalid of ["not a url", "ws://host.test:65536/", "ws://256.0.0.1/"]) {
    expect(() => withSearchParams(invalid, { a: "1" })).toThrow();
  }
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
