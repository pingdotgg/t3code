import "~/index.css";

import { RegistryProvider } from "@effect/atom-react";
import { AVAILABLE_CONNECTION_STATE } from "@t3tools/client-runtime/connection";
import { EnvironmentId, ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import type { ServerProvider } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { environmentCatalog } from "../../connection/catalog";
import { serverEnvironment } from "../../state/server";
import { ChatGptWelcomeCoordinator } from "./ChatGptWelcomeCoordinator";

const environmentId = EnvironmentId.make("local");

function sharingCodex(profileId: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(`codex_${profileId}`),
    driver: ProviderDriverKind.make("codex"),
    displayName: `ChatGPT - ${profileId}`,
    installed: true,
    enabled: true,
    version: "test-version",
    status: "ready",
    auth: { status: "authenticated", subscriptionSharing: true, profileId },
    checkedAt: "2026-11-06T00:00:00.000Z",
    models: [],
    skills: [],
    slashCommands: [],
  };
}

describe("ChatGptWelcomeCoordinator", () => {
  it("welcomes each connected ChatGPT profile once", async () => {
    localStorage.removeItem("t3:chatgpt-sharing-welcome:v1");
    const entries = new Map([[environmentId, { enabled: true, target: { label: "This Mac" } }]]);
    const connected = { ...AVAILABLE_CONNECTION_STATE, phase: "connected" };
    const mount = (providers: ReadonlyArray<ServerProvider>) =>
      render(
        <RegistryProvider
          initialValues={[
            [
              environmentCatalog.catalogAtom,
              AsyncResult.success({ isReady: true, entries }),
              { skipInitialRun: true },
            ],
            [
              environmentCatalog.stateAtom(environmentId),
              AsyncResult.success(connected),
              { skipInitialRun: true },
            ],
            [
              serverEnvironment.configProjection({ environmentId, input: {} }),
              AsyncResult.success({ source: "live", config: { providers } }),
              { skipInitialRun: true },
            ],
          ]}
        >
          <ChatGptWelcomeCoordinator />
        </RegistryProvider>,
      );
    {
      await using _first = await mount([sharingCodex("personal")]);
      await expect.element(page.getByText("Your ChatGPT plan is connected")).toBeVisible();
      await expect.element(page.getByText("ChatGPT - personal on This Mac")).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "Continue" }));
      await expect
        .element(page.getByText("Your ChatGPT plan is connected"))
        .not.toBeInTheDocument();
    }

    await using _second = await mount([sharingCodex("personal"), sharingCodex("work")]);
    await expect.element(page.getByText("ChatGPT - work on This Mac")).toBeVisible();
  });
});
