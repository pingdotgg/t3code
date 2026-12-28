import type { ExtensionHost, ExtensionVisibility } from "@t3tools/extension-api/web";
import { describe, expect, it } from "vite-plus/test";

import { registerWebExtension } from "../../../../packages/extension-api/fixtures/example/web";
import {
  collectWebExtension,
  matchExtensionRoute,
  parseExtensionPath,
  translateExtensionMessage,
  visibleExtensionCommands,
  webExtension,
} from "./webExtension";

const Page = () => null;

describe("the web extension registry", () => {
  it("is empty in a build without an extension", () => {
    expect(webExtension()).toBeNull();
  });

  it("collects the example extension's mode, command and catalogs", () => {
    const extension = collectWebExtension("example", registerWebExtension);
    expect(extension.mode?.routes.map((route) => route.path)).toEqual(["", "people/$name"]);
    expect(extension.commands.map((command) => command.id)).toEqual(["open"]);
    expect(translateExtensionMessage(extension.catalogs, "de", "mode.label")).toBe("Beispiel");
    expect(translateExtensionMessage(extension.catalogs, "de", "home.title")).toBe("Example home");
  });
});

describe("an extension's permission check", () => {
  const collect = (visibility: ExtensionVisibility) =>
    collectWebExtension("example", (ctx) => {
      registerWebExtension(ctx);
      ctx.setVisibility(() => ({ subscribe: () => () => {}, get: () => visibility }));
    });
  const offered = (visibility: ExtensionVisibility) => {
    const extension = collect(visibility);
    const answer = extension.visibility?.({} as ExtensionHost).get() ?? null;
    return visibleExtensionCommands(extension, answer).map((command) => command.id);
  };

  it("offers only the commands the person may use", () => {
    expect(offered({ mode: true, command: () => true, hostPage: () => null })).toEqual(["open"]);
    expect(offered({ mode: true, command: () => false, hostPage: () => null })).toEqual([]);
  });

  it("offers nothing while the extension is not available", () => {
    expect(
      visibleExtensionCommands(collectWebExtension("example", registerWebExtension), null),
    ).toEqual([]);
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
