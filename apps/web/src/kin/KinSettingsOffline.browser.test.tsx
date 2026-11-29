import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

vi.mock("../components/chat/GlobalVoiceInputIndicator", () => ({
  GlobalVoiceInputIndicator: () => null,
}));

// The company's host after its connection dropped: its last answer is still known.
vi.mock(import("./useKinHost"), async (importOriginal) => ({
  ...(await importOriginal()),
  useKinHost: () =>
    ({
      _tag: "host",
      environmentId: "env-1",
      connected: false,
      probe: { _tag: "ready", orgs: { me: [{ orgId: "org-1", personId: "p-owner" }] } },
    }) as never,
}));

vi.mock(import("./useKinOwnerLevel"), async (importOriginal) => ({
  ...(await importOriginal()),
  useKinOwnerLevel: () => true,
  useKinPlaceReach: () => null,
  useKinSeesClients: () => true,
}));

vi.mock(import("./useKinShell"), async (importOriginal) => ({
  ...(await importOriginal()),
  useKinSectionOn: () => true,
}));

vi.mock(import("./kinClient"), async (importOriginal) => {
  const real = await importOriginal();
  const { Atom: A } = await import("effect/reactivity");
  const allowed = A.make(true);
  const granted = <C extends object>(command: C) => ({ ...command, permissionAtom: () => allowed });
  return {
    ...real,
    kinClient: {
      ...real.kinClient,
      recommendationAskAgain: granted(real.kinClient.recommendationAskAgain),
      memorySaveRules: granted(real.kinClient.memorySaveRules),
    },
  };
});

// The page itself has its own tests; here it is only what the owner is typing into.
vi.mock("./settings/KinRulesPage", () => ({
  KinRulesPage: () => <textarea aria-label="Standing rules" />,
}));

import { KIN_SECTIONS_PAGE } from "@t3tools/client-runtime/kin/kinShell";

import { render } from "../../test/render";
import { SidebarProvider } from "../components/ui/sidebar";
import { KinSettingsModalHost } from "./KinSettingsView";

describe("Kin's Settings while its host is offline", () => {
  it("stays open on the page being typed into, with the typing kept", async () => {
    await using _screen = await render(
      <SidebarProvider>
        <KinSettingsModalHost />
      </SidebarProvider>,
      { router: "/kin?settings=rules" },
    );
    const rules = page.getByRole("textbox", { name: "Standing rules" });
    await userEvent.fill(rules.element(), "Invented rule: mine.");
    await expect.element(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
    await expect.element(rules).toHaveValue("Invented rule: mine.");
  });

  it("shows a page that once looked its host up itself, not a blank one", async () => {
    await using _screen = await render(
      <SidebarProvider>
        <KinSettingsModalHost />
      </SidebarProvider>,
      { router: "/kin?settings=sections" },
    );
    await expect.element(page.getByText(KIN_SECTIONS_PAGE.intro)).toBeVisible();
  });
});
