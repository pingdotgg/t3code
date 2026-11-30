import { EnvironmentId } from "@t3tools/contracts";
import { getTranslationsSnapshot, GTProvider } from "gt-react";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import * as Option from "effect/Option";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { initializeI18n } from "../../i18n/initializeI18n";
import { SourceControlAccountSettings } from "./SourceControlAccountSettings";
import { DiscoveryItemRow } from "./SourceControlSettings";

it("announces the account only while its name is revealed", async () => {
  const definition = sourceControlClients.find("github");
  if (!definition?.credentials) throw new Error("GitHub credentials are required for this test");
  const account = "demo-user";
  const label = "Toggle source control account visibility";
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SourceControlAccountSettings
        environmentId={EnvironmentId.make("account-visibility-test")}
        definition={definition}
        credentials={definition.credentials}
        auth={{
          status: "authenticated",
          account: Option.some(account),
          host: Option.some("github.com"),
          detail: Option.none(),
          accounts: [{ host: "github.com", account, active: true, authenticated: true }],
        }}
        onSaved={vi.fn()}
      />
    </AppAtomRegistryProvider>,
  );
  const toggle = screen.getByRole("button", { name: label, exact: true });
  await expect.element(toggle).toHaveAccessibleName(label);
  await userEvent.click(toggle);

  const revealed = screen.getByRole("button", { pressed: true }).last();
  await expect.element(revealed).toHaveAccessibleName(`${label}: ${account}`);
  await userEvent.click(revealed);

  await expect.element(toggle).toHaveAccessibleName(label);
  await expect.element(toggle).not.toHaveTextContent(account);
});

it.each([
  { locale: "en", name: "Git availability" },
  { locale: "de", name: "Verfügbarkeit von Git" },
])("names the Git availability switch in $locale", async ({ locale, name }) => {
  // GTProvider leaves its locale in a cookie; this sets it back to English.
  initializeI18n(() => {});
  const translations = await getTranslationsSnapshot(locale);
  await using screen = await render(
    <GTProvider locale={locale} translations={translations}>
      <DiscoveryItemRow
        item={{
          kind: "git",
          implemented: true,
          label: "Git",
          status: "available",
          version: Option.some("2.47.0"),
          installHint: "Install Git",
          detail: Option.none(),
        }}
      />
    </GTProvider>,
  );
  await expect.element(screen.getByRole("switch")).toHaveAccessibleName(name);
});
