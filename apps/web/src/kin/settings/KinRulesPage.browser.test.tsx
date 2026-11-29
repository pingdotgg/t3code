import type { KinMemoryRules, KinMemorySaveRulesInput } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { KIN_RULES_COPY } from "@t3tools/client-runtime/kin/kinRules";

import { render } from "../../../test/render";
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
}));

vi.mock(import("../useKinHost"), async (importOriginal) => ({
  ...(await importOriginal()),
  kinHostConnected: () => true,
  useKinGate: () => null,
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
  host.show();
}

const rulesPage = () => (
  <AppAtomRegistryProvider>
    <KinRulesPage environmentId={"env-1" as never} orgId={"org-1" as never} />
  </AppAtomRegistryProvider>
);

const editor = () => page.getByRole("textbox", { name: KIN_RULES_COPY.title, exact: true });
const saveButton = () => page.getByRole("button", { name: KIN_RULES_COPY.save });

describe("Settings → Standing rules", () => {
  it("saves the owner's rules over the revision opened and says when agents use them", async () => {
    setup();
    await using _screen = await render(rulesPage());
    await expect.element(editor()).toHaveValue(OPENED.text);
    await expect.element(saveButton()).toBeDisabled();
    await userEvent.fill(editor().element(), "Invented rule: quote in dollars.\n");
    await expect.element(page.getByText(KIN_RULES_COPY.unsaved)).toBeVisible();
    await userEvent.click(saveButton());
    await expect.element(page.getByText(KIN_RULES_COPY.saved)).toBeVisible();
    expect(host.saves).toEqual([
      { orgId: "org-1", text: "Invented rule: quote in dollars.\n", revision: OPENED.revision },
    ]);
    await expect.element(editor()).toHaveValue("Invented rule: quote in dollars.\n");
  });

  it("keeps the draft when the rules changed meanwhile, shows theirs, and saves again only when asked", async () => {
    setup();
    await using _screen = await render(rulesPage());
    await expect.element(editor()).toHaveValue(OPENED.text);
    await userEvent.fill(editor().element(), "Invented rule: mine.\n");
    host.changedTo = THEIRS;
    await userEvent.click(saveButton());
    await expect.element(page.getByText(KIN_RULES_COPY.stale.title)).toBeVisible();
    await expect
      .element(page.getByRole("textbox", { name: KIN_RULES_COPY.stale.current }))
      .toHaveValue(THEIRS.text);
    // Beside the current rules, the editor is named as the owner's own text.
    await expect
      .element(page.getByRole("textbox", { name: KIN_RULES_COPY.stale.yours }))
      .toHaveValue("Invented rule: mine.\n");
    // Nothing went again on its own, not even a held Cmd/Ctrl+S repeating over the current rules.
    expect(host.saves).toHaveLength(1);
    page
      .getByRole("textbox", { name: KIN_RULES_COPY.stale.yours })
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
    await expect
      .element(page.getByRole("textbox", { name: KIN_RULES_COPY.stale.yours }))
      .toHaveValue("Invented rule: mine.\n");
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
});
