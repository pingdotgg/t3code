import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { SpaceBlockId, SpacePageId, SpaceViewId } from "@t2code/contracts/spaces";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { render } from "../../test/render";

const mocks = vi.hoisted(() => ({
  features: {} as Record<string, boolean>,
  query: {} as Record<string, unknown>,
  commands: [] as Array<{ label: string; value: unknown }>,
  copied: [] as string[],
}));

vi.mock(import("../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: (() => ({
    serverConfig: {
      settings: { spacesPageSharingEnabled: true },
      environment: { capabilities: { spaces: { version: 2, features: mocks.features } } },
    },
  })) as never,
}));

vi.mock(import("../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => mocks.query) as never,
}));

vi.mock(import("../state/use-atom-command"), () => ({
  useAtomCommand: ((command: { label: string }) => (value: unknown) => {
    mocks.commands.push({ label: command.label, value });
    return Promise.resolve({ _tag: "Success" });
  }) as never,
}));

vi.mock(import("../hooks/useCopyToClipboard"), async (original) => ({
  ...(await original()),
  useCopyToClipboard: (() => ({
    copyToClipboard: (text: string) => mocks.copied.push(text),
    isCopied: false,
  })) as never,
}));

vi.mock(import("../state/spaces"), async (original) => {
  const actual = await original();
  const command = (label: string) => ({ label, permissionAtom: () => Atom.make(true) });
  return {
    ...actual,
    spacesEnvironment: {
      ...actual.spacesEnvironment,
      pageShare: () =>
        Atom.make({
          url: "https://host.example/shared-page#page.sig",
          share: { acceptResponses: true, expiresAt: "2999-01-01T00:00:00.000Z" },
        }),
      formLink: () => "form-link-query",
      createPageShare: command("create-page"),
      stopPageShare: command("stop-page"),
      setPageShareResponses: command("responses"),
      createFormLink: command("create-form"),
      stopFormLink: command("stop-form"),
    } as never,
  };
});

import { SpacePageShareDialogHost } from "./SpacePageShareDialog";
import { openSpacePageShareDialog } from "./spacePageShareDialogState";

const target = {
  environmentId: EnvironmentId.make("env"),
  pageId: SpacePageId.make("p1"),
  form: { blockId: SpaceBlockId.make("b1"), viewId: SpaceViewId.make("v1") },
};
const formLink = (expiresAt: string) => ({
  data: {
    link: {
      url: "https://host.example/shared-page?form=1#f.l1.sig",
      link: { id: "l1", expiresAt },
    },
  },
  error: null,
});

async function open(
  setup: { features?: Record<string, boolean>; query?: Record<string, unknown> } = {},
) {
  mocks.features = setup.features ?? { databaseChartFormFeed: true, formLinks: true };
  mocks.query = setup.query ?? { data: { link: null }, error: null };
  mocks.commands = [];
  mocks.copied = [];
  const screen = await render(
    <AppAtomRegistryProvider>
      <SpacePageShareDialogHost />
    </AppAtomRegistryProvider>,
    { router: "/" },
  );
  openSpacePageShareDialog(target);
  return screen;
}

describe("SpacePageShareDialog form link", () => {
  it("creates a form link on its own, with the page link kept apart", async () => {
    await using _screen = await open();
    await expect.element(page.getByRole("heading", { name: "Form link" })).toBeVisible();
    await expect.element(page.getByRole("textbox", { name: "Page link" })).toBeVisible();
    expect(page.getByRole("textbox", { name: "Form link" }).elements()).toHaveLength(0);
    expect(document.body.textContent).not.toContain("form=1");

    await page.getByRole("button", { name: "Create form link" }).click();
    expect(mocks.commands).toEqual([
      {
        label: "create-form",
        value: {
          environmentId: target.environmentId,
          input: {
            pageId: target.pageId,
            blockId: target.form.blockId,
            viewId: target.form.viewId,
          },
        },
      },
    ]);
  });

  it("copies, replaces and stops an active form link", async () => {
    await using _screen = await open({ query: formLink("2999-01-01T00:00:00.000Z") });
    const input = page.getByRole("textbox", { name: "Form link" });
    await expect.element(input).toHaveValue("https://host.example/shared-page?form=1#f.l1.sig");

    await page.getByRole("button", { name: "Copy" }).first().click();
    expect(mocks.copied).toEqual(["https://host.example/shared-page?form=1#f.l1.sig"]);

    await page.getByRole("button", { name: "Create new form link" }).click();
    await page.getByRole("button", { name: "Stop form link" }).click();
    expect(mocks.commands.map((entry) => entry.label)).toEqual(["create-form", "stop-form"]);
  });

  it("says an expired form link needs a new one", async () => {
    await using _screen = await open({ query: formLink("2000-01-01T00:00:00.000Z") });
    await expect
      .element(page.getByText(/This link has expired\. Create a new form link/))
      .toBeVisible();
  });

  it("offers no form link on a server without form links", async () => {
    await using _screen = await open({ features: { databaseChartFormFeed: true } });
    await expect.element(page.getByRole("textbox", { name: "Page link" })).toBeVisible();
    expect(page.getByRole("heading", { name: "Form link" }).elements()).toHaveLength(0);
  });
});
