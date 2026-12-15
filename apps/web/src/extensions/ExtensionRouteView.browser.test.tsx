import { ExtensionHostContext, type ExtensionHost } from "@t3tools/extension-api/web";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { registerWebExtension } from "../../../../packages/extension-api/fixtures/example/web";
import { render } from "../../test/render";
import { ExtensionRouteView } from "./ExtensionRouteView";
import {
  collectWebExtension,
  matchExtensionRoute,
  translateExtensionMessage,
} from "./webExtension";

const example = collectWebExtension("example", registerWebExtension);

/** A host whose one query answers `greeting`, standing in for the app's socket. */
const fakeHost = (greeting: string | undefined): ExtensionHost => {
  const constant = <S,>(state: S) => ({ subscribe: () => () => {}, get: () => state });
  return {
    environmentId: "environment-test",
    locale: "en",
    t: (key, values) => translateExtensionMessage(example.catalogs, "en", key, values),
    navigation: { navigate: () => {}, openInPane: () => {}, openSignIn: () => {} },
    query: () =>
      constant({
        value: greeting === undefined ? undefined : { greeting, environmentId: "environment-test" },
        error: undefined,
        waiting: greeting === undefined,
        refresh: () => {},
      }) as never,
    command: () =>
      ({
        ...constant({ running: false, allowed: true }),
        run: async () => ({ ok: true, value: undefined }),
      }) as never,
    subscription: () => constant({ value: undefined, error: undefined }) as never,
  };
};

describe("extension routes", () => {
  it("shows nothing of an extension in a build without one", async () => {
    await using screen = await render(
      <ExtensionRouteView pathname="/x/example/people/Ada" placement="page" />,
    );
    await expect.element(screen.getByText("This page isn't available here.")).toBeVisible();
  });

  it("renders the example extension's route with data from the host's hooks", async () => {
    const match = matchExtensionRoute(example.mode?.routes ?? [], "people/Ada");
    expect(match?.params).toEqual({ name: "Ada" });
    const Person = match!.route.component;

    await using loading = await render(
      <ExtensionHostContext value={fakeHost(undefined)}>
        <Person params={match!.params} placement="pane" />
      </ExtensionHostContext>,
    );
    await expect.element(loading.getByText("Loading")).toBeVisible();

    await using answered = await render(
      <ExtensionHostContext value={fakeHost("Hello, Ada")}>
        <Person params={match!.params} placement="page" />
      </ExtensionHostContext>,
    );
    await expect.element(answered.getByText("Hello, Ada")).toBeVisible();
  });
});
