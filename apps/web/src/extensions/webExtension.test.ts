import { describe, expect, it } from "vite-plus/test";

import { registerWebExtension } from "../../../../packages/extension-api/fixtures/example/web";
import {
  collectWebExtension,
  matchExtensionRoute,
  parseExtensionPath,
  translateExtensionMessage,
  WEB_EXTENSION,
} from "./webExtension";

const Page = () => null;

describe("the web extension registry", () => {
  it("is empty in a build without an extension", () => {
    expect(WEB_EXTENSION).toBeNull();
  });

  it("collects the example extension's mode, command and catalogs", () => {
    const extension = collectWebExtension("example", registerWebExtension);
    expect(extension.mode?.routes.map((route) => route.path)).toEqual(["", "people/$name"]);
    expect(extension.commands.map((command) => command.id)).toEqual(["open"]);
    expect(translateExtensionMessage(extension.catalogs, "de", "mode.label")).toBe("Beispiel");
    expect(translateExtensionMessage(extension.catalogs, "de", "home.title")).toBe("Example home");
  });
});

describe("matchExtensionRoute", () => {
  const routes = [
    { path: "", component: Page },
    { path: "items/$id", component: Page },
    { path: "items/new", component: Page },
    { path: "items/$id/files", component: Page },
  ];

  it("matches home, parameters and prefers static segments", () => {
    expect(matchExtensionRoute(routes, "")?.route.path).toBe("");
    expect(matchExtensionRoute(routes, "items/a%2Fb")).toEqual({
      route: routes[1],
      params: { id: "a/b" },
    });
    expect(matchExtensionRoute(routes, "items/new")?.route.path).toBe("items/new");
    expect(matchExtensionRoute(routes, "items/7/files")?.params).toEqual({ id: "7" });
    expect(matchExtensionRoute(routes, "elsewhere")).toBeNull();
    expect(matchExtensionRoute(routes, "items/%E0%A4%A")).toBeNull();
  });

  it("parses extension paths", () => {
    expect(parseExtensionPath("/x/example/people/ada")).toEqual({
      id: "example",
      rest: "people/ada",
    });
    expect(parseExtensionPath("/x/example")).toEqual({ id: "example", rest: "" });
    expect(parseExtensionPath("/settings")).toBeNull();
  });
});

describe("translateExtensionMessage", () => {
  it("fills placeholders and falls back to the key", () => {
    const catalogs = new Map([["en", { created: "Created {name} at {count}" }]]);
    expect(translateExtensionMessage(catalogs, "fr", "created", { name: "A", count: 2 })).toBe(
      "Created A at 2",
    );
    expect(translateExtensionMessage(catalogs, "en", "missing")).toBe("missing");
  });
});
