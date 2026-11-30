import type { KinMemoryRules, KinMemorySaveRulesInput } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { KIN_RULES_COPY } from "@t3tools/client-runtime/kin/kinRules";

import { render } from "../../../test/render";
import { AppRouteModal, AppRouteModalClose } from "../../components/AppRouteModal";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { KinRulesPage } from "./KinRulesPage";

const OPENED: KinMemoryRules = {
  text: "Invented rule: quote in euros.\n",
  revision: "a".repeat(40),
  changedAt: "2026-11-20T09:41:00.000Z",
  changedBy: "Mira Holt",
  lastSyncedAt: "2026-11-20T09:45:00.000Z",
};
const THEIRS: KinMemoryRules = {
  ...OPENED,
  text: "Invented rule: quote in kroner.\n",
  revision: "b".repeat(40),
  changedBy: "Oren Vale",
};

const host = vi.hoisted(() => ({
  rules: null as KinMemoryRules | null,
  saves: [] as Array<KinMemorySaveRulesInput>,
  /** The next save finds the rules changed to these. */
  changedTo: null as KinMemoryRules | null,
  show: () => {},
  /** The page's minute clock. */
  minute: 0,
  ticked: new Set<() => void>(),
}));

vi.mock("../../components/chat/GlobalVoiceInputIndicator", () => ({
  GlobalVoiceInputIndicator: () => null,
}));

vi.mock(import("../useKinClock"), async (importOriginal) => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    host.ticked.add(listener);
    return () => host.ticked.delete(listener);
  };
  return {
    ...(await importOriginal()),
    useNowMinuteMs: () => useSyncExternalStore(subscribe, () => host.minute),
  };
});

vi.mock(import("../useKinHost"), async (importOriginal) => ({
  ...(await importOriginal()),
  kinHostConnected: () => true,
  useKinGate: () => null,
  useKinHostAt: () =>
    ({
      _tag: "host",
      probe: {
        _tag: "ready",
        orgs: { orgs: [], me: [{ orgId: "org-1", personId: "p-owner", displayName: "Mira Holt" }] },
      },
    }) as never,
}));

vi.mock(import("../kinClient"), async (importOriginal) => {
  const real = await importOriginal();
  const { Atom: A, AsyncResult: R } = await import("effect/reactivity");
  const Cause = await import("effect/Cause");
  const { appAtomRegistry: registry } = await import("../../rpc/atomRegistry");
  const { KinMemoryRulesChanged } = await import("@t3tools/contracts");
  const read = A.make(() => R.success({ ...host.rules! })).pipe(A.keepAlive);
  host.show = () => registry.refresh(read);
  // Spread through a type parameter, so the fake keeps the real command's type.
  const fake = <C extends object>(real: C, over: object) => ({ ...real, ...over });
  return {
    ...real,
    kinClient: {
      ...real.kinClient,
      memoryRules: () => read,
      memorySaveRules: fake(real.kinClient.memorySaveRules, {
        run: async (_registry: unknown, { input }: { readonly input: KinMemorySaveRulesInput }) => {
          host.saves.push(input);
          const changed = host.changedTo;
          if (changed !== null) {
            host.changedTo = null;
            host.rules = changed;
            return R.failure(
              Cause.fail(new KinMemoryRulesChanged({ message: "Changed.", current: changed })),
            );
          }
          host.rules = { ...OPENED, text: input.text, revision: "c".repeat(40) };
          return R.success(host.rules);
        },
      }),
    },
  };
});

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand:
    (command: { run: (registry: unknown, input: unknown) => Promise<unknown> }) =>
    (input: unknown) =>
      command.run(null, input),
}));

function setup() {
  host.rules = OPENED;
  host.saves.length = 0;
  host.changedTo = null;
  host.minute = Date.parse(OPENED.lastSyncedAt!);
  host.show();
}

/** The page as Settings shows it: inside the route modal, with its close button. */
const inSettings = (onClose: () => void) => (
  <AppAtomRegistryProvider>
    <AppRouteModal label="Settings" onClose={onClose}>
      <AppRouteModalClose />
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <KinRulesPage environmentId={"env-1" as never} orgId={"org-1" as never} />
      </div>
    </AppRouteModal>
  </AppAtomRegistryProvider>
);
const discardQuestion = () => page.getByRole("alertdialog", { name: "Discard what you typed?" });

const rulesPage = () => (
  <AppAtomRegistryProvider>
    <KinRulesPage environmentId={"env-1" as never} orgId={"org-1" as never} />
  </AppAtomRegistryProvider>
);

const rule = (text: string) => page.getByText(text, { exact: true });
const ruleField = () => page.getByRole("textbox", { name: KIN_RULES_COPY.field, exact: true });
const saveButton = () => page.getByRole("button", { name: KIN_RULES_COPY.save });
/** Opens a rule's field from its pencil, writes `to`, and keeps it with Enter. */
async function editRule(from: string, to: string) {
  await userEvent.click(page.getByRole("button", { name: KIN_RULES_COPY.edit(from) }));
  await userEvent.fill(ruleField().element(), to);
  await userEvent.keyboard("{Enter}");
}
const EUROS = "Invented rule: quote in euros.";

describe("Settings → Standing rules", () => {
  it("saves a rule changed in its row over the revision opened and says when agents use them", async () => {
    setup();
    await using _screen = await render(rulesPage());
    await expect.element(rule(EUROS)).toBeVisible();
    await expect.element(saveButton()).not.toBeInTheDocument();
    await editRule(EUROS, "Invented rule: quote in dollars.");
    await expect.element(page.getByText(KIN_RULES_COPY.unsaved)).toBeVisible();
    await userEvent.click(saveButton());
    await expect.element(page.getByText(KIN_RULES_COPY.saved)).toBeVisible();
    expect(host.saves).toEqual([
      { orgId: "org-1", text: "Invented rule: quote in dollars.\n", revision: OPENED.revision },
    ]);
    await expect.element(rule("Invented rule: quote in dollars.")).toBeVisible();
  });

  it("puts a rule back when its field's Esc discards the edit, and Settings stays open", async () => {
    setup();
    const onClose = vi.fn();
    await using _screen = await render(inSettings(onClose), { router: "/kin" });
    await userEvent.click(page.getByRole("button", { name: KIN_RULES_COPY.edit(EUROS) }));
    await userEvent.fill(ruleField().element(), "Invented rule: half typed");
    await expect.element(page.getByText(KIN_RULES_COPY.unsaved)).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(rule(EUROS)).toBeVisible();
    await expect.element(saveButton()).not.toBeInTheDocument();
    await expect.element(discardQuestion()).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("keeps the draft when the rules changed meanwhile, shows theirs, and saves again only when asked", async () => {
    setup();
    await using _screen = await render(rulesPage());
    await editRule(EUROS, "Invented rule: mine.");
    host.changedTo = THEIRS;
    await userEvent.click(saveButton());
    await expect.element(page.getByText(KIN_RULES_COPY.stale.title)).toBeVisible();
    await expect
      .element(page.getByRole("textbox", { name: KIN_RULES_COPY.stale.current }))
      .toHaveValue(THEIRS.text);
    // Beside the current rules, the list is named as the owner's own text.
    const yours = page.getByRole("region", { name: KIN_RULES_COPY.stale.yours });
    await expect.element(yours.getByText("Invented rule: mine.", { exact: true })).toBeVisible();
    // Nothing went again on its own, not even a held Cmd/Ctrl+S repeating over the current rules.
    expect(host.saves).toHaveLength(1);
    page
      .getByRole("button", { name: KIN_RULES_COPY.edit("Invented rule: mine.") })
      .element()
      .dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "s",
          metaKey: true,
          ctrlKey: true,
          repeat: true,
          bubbles: true,
        }),
      );
    expect(host.saves).toHaveLength(1);
    // Save over rules someone else just wrote asks first, and Cancel sends nothing.
    await userEvent.click(saveButton());
    await expect.element(page.getByText(KIN_RULES_COPY.stale.replace.title)).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Cancel" }));
    expect(host.saves).toHaveLength(1);
    await expect.element(yours.getByText("Invented rule: mine.", { exact: true })).toBeVisible();
    await userEvent.click(saveButton());
    await userEvent.click(
      page
        .getByRole("alertdialog")
        .getByRole("button", { name: KIN_RULES_COPY.stale.replace.action }),
    );
    await expect.element(page.getByText(KIN_RULES_COPY.saved)).toBeVisible();
    expect(host.saves.map((save) => save.revision)).toEqual([OPENED.revision, THEIRS.revision]);
    await expect.element(page.getByText(KIN_RULES_COPY.stale.title)).not.toBeInTheDocument();
  });

  it("asks before the close button or Esc closes Settings over a draft, and Keep editing keeps it", async () => {
    setup();
    const onClose = vi.fn();
    await using _screen = await render(inSettings(onClose), { router: "/kin" });
    await editRule(EUROS, "Invented rule: mine.");
    const mine = rule("Invented rule: mine.");

    await userEvent.click(page.getByRole("button", { name: "Close" }));
    await expect.element(discardQuestion()).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Keep editing" }));
    await expect.element(discardQuestion()).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("dialog", { name: "Settings" }))
      .toHaveAttribute("data-open");
    await expect.element(mine).toBeVisible();

    (
      page
        .getByRole("button", { name: KIN_RULES_COPY.edit("Invented rule: mine.") })
        .element() as HTMLElement
    ).focus();
    await userEvent.keyboard("{Escape}");
    await expect.element(discardQuestion()).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Keep editing" }));
    await expect
      .element(page.getByRole("dialog", { name: "Settings" }))
      .toHaveAttribute("data-open");
    await expect.element(mine).toBeVisible();
    expect(onClose).not.toHaveBeenCalled();

    await userEvent.click(page.getByRole("button", { name: "Close" }));
    await userEvent.click(page.getByRole("button", { name: "Discard" }));
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it("asks Keep editing or Discard before another route takes a draft away", async () => {
    setup();
    await using screen = await render(rulesPage(), { router: "/kin" });
    await editRule(EUROS, "Invented rule: mine.");
    void screen.router!.navigate({ to: "/settings/general" });
    await expect.element(discardQuestion()).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Keep editing" }));
    expect(screen.router!.state.location.pathname).toBe("/kin");
    await expect.element(rule("Invented rule: mine.")).toBeVisible();
    void screen.router!.navigate({ to: "/settings/general" });
    await userEvent.click(page.getByRole("button", { name: "Discard" }));
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe("/settings/general"),
    );
  });

  it("keeps Save in view at 1280×800 while the current rules show above the owner's list", async () => {
    setup();
    await page.viewport(1280, 800);
    await using _screen = await render(inSettings(vi.fn()), { router: "/kin" });
    await editRule(EUROS, "Invented rule: mine.");
    const text = page
      .getByRole("button", { name: KIN_RULES_COPY.edit("Invented rule: mine.") })
      .element();
    host.changedTo = THEIRS;
    text.dispatchEvent(
      new KeyboardEvent("keydown", { key: "s", metaKey: true, ctrlKey: true, bubbles: true }),
    );
    await expect.element(page.getByText(KIN_RULES_COPY.stale.title)).toBeVisible();
    // As Settings opens the page: scrolled to its top.
    for (let node = text.parentElement; node !== null; node = node.parentElement)
      node.scrollTop = 0;
    const save = saveButton().element().getBoundingClientRect();
    const settings = page
      .getByRole("dialog", { name: "Settings" })
      .element()
      .getBoundingClientRect();
    expect(save.bottom).toBeLessThanOrEqual(Math.min(settings.bottom, window.innerHeight));
  });

  it("names the owner's own change as theirs", async () => {
    setup();
    await using _screen = await render(rulesPage());
    await expect.element(page.getByText(/^Changed .+ by you$/)).toBeVisible();
  });
});
