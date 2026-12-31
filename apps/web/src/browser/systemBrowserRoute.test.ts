import { expect, it } from "vite-plus/test";

import { systemBrowserRoute, type SystemBrowserRouteInput } from "./systemBrowserRoute";

const noPrivateAddress = (): string => {
  throw new Error("no private route");
};

/** Desktop, connected to another machine over its LAN address, with forwarding allowed. */
const route = (input: Partial<SystemBrowserRouteInput> & { readonly url: string }) =>
  systemBrowserRoute({
    isElectron: true,
    httpBaseUrl: "http://192.168.1.25:3773",
    tunnelsLoopback: true,
    forwardable: true,
    local: false,
    privateAddressUrl: () => "http://192.168.1.25:3000/docs",
    ...input,
  });

it("forwards another machine's localhost page on desktop", () => {
  expect(route({ url: "http://localhost:3000/docs" })).toEqual({ kind: "forward", port: 3000 });
  expect(route({ url: "http://[::1]:5173/" })).toEqual({ kind: "forward", port: 5173 });
  expect(route({ url: "https://0.0.0.0/" })).toEqual({ kind: "forward", port: 443 });
});

it("opens pages that are not an environment's localhost as written", () => {
  const open = (url: string) => ({ kind: "open", url });
  expect(route({ url: "https://example.com/docs" })).toEqual(open("https://example.com/docs"));
  expect(route({ url: "http://localhost:3000/", local: true })).toEqual(
    open("http://localhost:3000/"),
  );
  expect(route({ url: "http://localhost:3000/", tunnelsLoopback: false })).toEqual(
    open("http://localhost:3000/"),
  );
});

it("uses the environment's private address when no forward can start, or refuses", () => {
  const url = "http://localhost:3000/docs";
  expect(route({ url, forwardable: false })).toEqual({
    kind: "open",
    url: "http://192.168.1.25:3000/docs",
  });
  expect(route({ url, isElectron: false, tunnelsLoopback: false })).toEqual({
    kind: "open",
    url: "http://192.168.1.25:3000/docs",
  });
  expect(route({ url, forwardable: false, privateAddressUrl: noPrivateAddress })).toEqual({
    kind: "unreachable",
    port: 3000,
  });
});

it("opens an SSH environment's own tunnelled server directly and forwards its other ports", () => {
  const ssh = { httpBaseUrl: "http://127.0.0.1:41234" };
  const asset = "http://localhost:41234/api/assets/report.html";
  expect(route({ ...ssh, url: asset })).toEqual({ kind: "open", url: asset });
  expect(route({ ...ssh, url: asset, forwardable: false })).toEqual({ kind: "open", url: asset });
  expect(route({ ...ssh, url: "https://localhost:41234/" })).toEqual({
    kind: "forward",
    port: 41234,
  });
  expect(route({ ...ssh, url: "http://localhost:3000/" })).toEqual({ kind: "forward", port: 3000 });
});

it("never sends a tunnelled environment's page to this computer's own port", () => {
  expect(
    route({
      httpBaseUrl: "http://127.0.0.1:41234",
      url: "http://localhost:3000/",
      forwardable: false,
      privateAddressUrl: () => "http://localhost:3000/",
    }),
  ).toEqual({ kind: "unreachable", port: 3000 });
});

it("keeps a self-hosted web client's own loopback environment on loopback", () => {
  expect(
    route({
      isElectron: false,
      tunnelsLoopback: false,
      httpBaseUrl: "http://127.0.0.1:3773",
      url: "http://127.0.0.1:8081/",
      privateAddressUrl: () => "http://127.0.0.1:8081/",
    }),
  ).toEqual({ kind: "open", url: "http://127.0.0.1:8081/" });
});
