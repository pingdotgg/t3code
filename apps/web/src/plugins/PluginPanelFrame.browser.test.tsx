import { EnvironmentId, ThreadId, type PluginManifest } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";
import { PluginPanelFrame } from "./PluginPanelFrame";
import { PluginViewSettings } from "./PluginViewSettings";

const { manifest, other } = vi.hoisted(() => {
  const manifest = {
    apiVersion: 1,
    id: "third-party.overview",
    name: "Overview settings",
    version: "1",
    contributes: {
      settingsFields: [
        { id: "team", label: "Team name", kind: "text", scope: "environment", default: "Release" },
        { id: "ready", label: "Ready", kind: "boolean", scope: "device", default: false },
      ],
      panels: [
        {
          id: "overview",
          name: "Overview",
          html: '<p onclick="alert(1)">{{setting:team}} / {{setting:ready}} / {{setting:unknown}}</p>',
        },
      ],
    },
  } satisfies PluginManifest;
  return { manifest, other: { ...manifest, id: "third-party.other", name: "Other settings" } };
});

vi.mock("./usePluginPresentation", () => ({
  usePluginPresentation: () => [
    { enabled: true, manifest },
    { enabled: true, manifest: other },
  ],
}));

it("updates a static panel with escaped values from its own scoped settings", async () => {
  const environmentId = EnvironmentId.make("plugin-panel-test");
  const surface = {
    kind: "plugin",
    id: "plugin:third-party.overview:overview",
    pluginId: manifest.id,
    panelId: "overview",
    title: "Overview",
  } as const;
  await using screen = await render(
    <>
      <PluginPanelFrame
        threadRef={{ environmentId, threadId: ThreadId.make("thread") }}
        surface={surface}
      />
      <div data-testid="own-settings">
        <PluginViewSettings environmentId={environmentId} manifest={manifest} />
      </div>
      <div data-testid="other-settings">
        <PluginViewSettings environmentId={environmentId} manifest={other} />
      </div>
    </>,
  );
  const readPanel = () => screen.container.querySelector("iframe")?.srcdoc ?? "";
  await expect.poll(readPanel).toContain("Release / false / {{setting:unknown}}");
  expect(readPanel()).not.toContain("onclick");

  await screen
    .getByTestId("other-settings")
    .getByRole("textbox", { name: "Team name" })
    .fill("Other");
  expect(readPanel()).toContain("Release / false");

  await screen
    .getByTestId("own-settings")
    .getByRole("textbox", { name: "Team name" })
    .fill("<img src=x onerror=alert(1)> &");
  await act(() => {
    (
      screen
        .getByTestId("own-settings")
        .getByRole("switch", { name: "Ready" })
        .element() as HTMLElement
    ).click();
  });
  await expect
    .poll(readPanel)
    .toContain("&lt;img src=x onerror=alert(1)&gt; &amp; / true / {{setting:unknown}}");
  expect(readPanel()).not.toContain("<img");
});
