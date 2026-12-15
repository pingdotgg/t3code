import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { chooseProductsHome, type ProductsServer } from "./moorageProducts.ts";

const LINUX = EnvironmentId.make("linux");
const DEV = EnvironmentId.make("dev");
const WINDOWS = EnvironmentId.make("windows");

const server = (
  id: EnvironmentId,
  keepsProducts: boolean | null,
  more: Partial<ProductsServer> = {},
) => ({ id, keepsProducts, starting: false, exampleWork: false, ...more }) satisfies ProductsServer;

describe("chooseProductsHome", () => {
  it.each([
    {
      name: "the primary when it keeps them, over another that does",
      servers: [server(DEV, true, { exampleWork: true }), server(LINUX, true)],
      primary: DEV,
      remembered: LINUX,
      home: DEV,
    },
    {
      name: "the remembered one while it is away, not another that answered",
      servers: [
        server(WINDOWS, false),
        server(LINUX, null),
        server(DEV, true, { exampleWork: true }),
      ],
      primary: WINDOWS,
      remembered: LINUX,
      home: LINUX,
    },
    {
      name: "the primary while it restarts, when it was the one used",
      servers: [server(LINUX, null)],
      primary: LINUX,
      remembered: LINUX,
      home: LINUX,
    },
    {
      name: "nothing while a server is still connecting",
      servers: [server(DEV, true, { exampleWork: true }), server(LINUX, null, { starting: true })],
      primary: null,
      remembered: null,
      home: null,
    },
    {
      name: "a server without made-up Work over a dev version",
      servers: [server(DEV, true, { exampleWork: true }), server(LINUX, true)],
      primary: null,
      remembered: null,
      home: LINUX,
    },
  ])("chooses $name", ({ servers, primary, remembered, home }) => {
    expect(chooseProductsHome(servers, primary, remembered).home).toBe(home);
  });
});
