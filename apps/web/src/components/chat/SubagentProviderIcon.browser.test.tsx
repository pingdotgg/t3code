import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  officialAcpRegistryIconUrlForAgentId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { deriveBrandedProviderInstanceEntries } from "../../providerInstances";
import { serverEnvironment } from "../../state/server";
import { render, stubGlobal } from "../../../test/render";
import { SubagentTooltipContent } from "./SubagentTooltipContent";
import { ThreadRelationshipIcon } from "./ThreadRelationshipIcon";
import { EnvironmentSubagentAvatar } from "./V2LifecycleRow";

const environmentId = EnvironmentId.make("env-local");
const agentIdInstanceId = ProviderInstanceId.make("codex-acp-custom");
const localInstanceId = ProviderInstanceId.make("local-acp-custom");

function makeAcpProvider(
  instanceId: ProviderInstanceId,
  displayName: string,
  iconUrl?: string,
): ServerProvider {
  return {
    instanceId,
    driver: ProviderDriverKind.make("acpRegistry"),
    displayName,
    ...(iconUrl ? { iconUrl } : {}),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
}

const agentIdProvider = makeAcpProvider(agentIdInstanceId, "Codex ACP");
const localProvider = makeAcpProvider(
  localInstanceId,
  "Local ACP",
  "https://cdn.agentclientprotocol.com/registry/v1/latest/stale.svg",
);

const settings: ServerSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    ...DEFAULT_SERVER_SETTINGS.providerInstances,
    [agentIdInstanceId]: {
      driver: ProviderDriverKind.make("acpRegistry"),
      enabled: true,
      displayName: "Codex ACP",
      config: {
        source: "registry",
        agentId: "codex-acp",
      },
    },
    [localInstanceId]: {
      driver: ProviderDriverKind.make("acpRegistry"),
      enabled: true,
      displayName: "Local ACP",
      config: {
        source: "local",
        commandPath: "/usr/local/bin/custom-acp",
      },
    },
  },
};

function makeSeededRegistry() {
  const registry = AtomRegistry.make({
    initialValues: [
      [serverEnvironment.providersValueAtom(environmentId), [agentIdProvider, localProvider]],
      [serverEnvironment.settingsValueAtom(environmentId), settings],
    ],
  });
  return {
    registry,
    [Symbol.dispose]() {
      registry.dispose();
    },
  };
}

it("EnvironmentSubagentAvatar resolves the ACP icon from the instance's registry agent id", async () => {
  stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  const expectedAgentUrl = officialAcpRegistryIconUrlForAgentId("codex-acp");
  expect(expectedAgentUrl).toBeTruthy();

  using seeded = makeSeededRegistry();
  await using byAgentId = await render(
    <RegistryContext value={seeded.registry}>
      <EnvironmentSubagentAvatar
        environmentId={environmentId}
        providerInstanceId={agentIdInstanceId}
        driver={agentIdProvider.driver}
        status="running"
      />
    </RegistryContext>,
  );

  await vi.waitFor(() =>
    expect(byAgentId.container.querySelector("img")?.getAttribute("src")).toBe(expectedAgentUrl),
  );
});

it("ThreadRelationshipIcon does not restore a stale registry icon for a local ACP command", async () => {
  stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>', {
          headers: { "content-type": "image/svg+xml" },
        }),
    ),
  );

  await using screen = await render(
    <>
      <span data-testid="local">
        <ThreadRelationshipIcon
          driver={localProvider.driver}
          provider={localProvider}
          providerEntries={deriveBrandedProviderInstanceEntries([localProvider], settings)}
          status="running"
        />
      </span>
      <span data-testid="unbranded">
        <ThreadRelationshipIcon
          driver={localProvider.driver}
          provider={localProvider}
          status="running"
        />
      </span>
    </>,
  );

  // The unbranded icon loads the same URL, so once it shows an image the local one would too.
  await vi.waitFor(() =>
    expect(screen.container.querySelector('[data-testid="unbranded"] img')).not.toBeNull(),
  );
  expect(screen.container.querySelector('[data-testid="local"] img')).toBeNull();
});

it("SubagentTooltipContent resolves the ACP icon from branded provider entries", async () => {
  stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  const expectedAgentUrl = officialAcpRegistryIconUrlForAgentId("codex-acp");
  const providerEntries = deriveBrandedProviderInstanceEntries([agentIdProvider], settings);

  await using screen = await render(
    <SubagentTooltipContent
      title="Implement feature"
      model="gpt-5.4"
      providerInstanceId={agentIdInstanceId}
      origin="provider_native"
      provider={agentIdProvider}
      providers={[agentIdProvider]}
      providerEntries={providerEntries}
      driver={agentIdProvider.driver}
      status="running"
    />,
  );

  await vi.waitFor(() =>
    expect(screen.container.querySelector("img")?.getAttribute("src")).toBe(expectedAgentUrl),
  );
});
