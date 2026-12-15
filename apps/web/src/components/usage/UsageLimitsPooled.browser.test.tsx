import { RegistryContext } from "@effect/atom-react";
import { xaiIcon } from "@t3tools/client-runtime/provider-clients";
import { EnvironmentId, ProviderDriverKind } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import "~/index.css";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { render } from "../../../test/render";
import { providerTextColor } from "../chat/ProviderInstanceIcon";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const CHECKED_AT = "2026-12-15T11:59:00.000Z";

it("renders the Grok mark and label for a CLIProxyAPI grok pool", async () => {
  const presentations = new Map([
    [
      EnvironmentId.make("primary"),
      {
        entry: { target: { label: "Local" } },
        serverConfig: {
          providers: [],
          usageLimitSources: [
            {
              id: "cliproxy-hub",
              kind: "cliproxy" as const,
              label: "CLIProxyAPI",
              endpoint: "https://hub.example.com",
              checkedAt: CHECKED_AT,
              accounts: [
                {
                  id: "xai-account.json",
                  driver: ProviderDriverKind.make("grok"),
                  email: "grok@example.com",
                  plan: "SuperGrok",
                  usageLimits: {
                    status: "available" as const,
                    checkedAt: CHECKED_AT,
                    windows: [
                      {
                        id: "subscription",
                        kind: "weekly" as const,
                        label: "Weekly",
                        usedPercent: 32,
                        resetsAt: "2026-12-19T18:00:00.000Z",
                        windowDurationMins: 7 * 24 * 60,
                      },
                    ],
                  },
                },
              ],
            },
          ],
        },
      },
    ],
  ]);

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled presentations={presentations as never} now={NOW} />
    </RegistryContext.Provider>,
  );

  const heading = screen.getByRole("heading", { level: 2, name: "Grok" });
  await expect.element(heading).toBeVisible();
  expect(heading.element().textContent).toBe("Grok");

  const svg = heading.element().querySelector("svg[data-provider-package-icon]");
  expect(svg).not.toBeNull();
  const paths = Array.from(svg?.querySelectorAll("path") ?? [], (node) => node.getAttribute("d"));
  expect(paths).toEqual(xaiIcon.paths.map((path) => path.d));

  expect(providerTextColor(ProviderDriverKind.make("grok"))).toEqual({
    className: "text-(--icon-light) dark:text-(--icon-dark)",
    style: { "--icon-light": xaiIcon.fill.light, "--icon-dark": xaiIcon.fill.dark },
  });
});
