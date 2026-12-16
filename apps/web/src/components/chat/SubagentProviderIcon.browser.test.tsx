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

import {
  brandProviderInstanceEntries,
  deriveProviderInstanceEntries,
} from "../../providerInstances";
import { serverEnvironment } from "../../state/server";
import { render, stubGlobal } from "../../../test/render";
import { SubagentTooltipContent } from "./SubagentTooltipContent";
import { EnvironmentSubagentAvatar } from "./V2LifecycleRow";

const environmentId = EnvironmentId.make("env-local");
const agentIdInstanceId = ProviderInstanceId.make("codex-acp-custom");
const explicitIconInstanceId = ProviderInstanceId.make("gemini-acp-custom");
const localInstanceId = ProviderInstanceId.make("local-acp-custom");

const explicitRegistryIconUrl = "https://cdn.agentclientprotocol.com/registry/v1/latest/gemini.svg";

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
const explicitIconProvider = makeAcpProvider(explicitIconInstanceId, "Gemini ACP");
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
    [explicitIconInstanceId]: {
      driver: ProviderDriverKind.make("acpRegistry"),
      enabled: true,
      displayName: "Gemini ACP",
      config: {
        source: "registry",
        registryIconUrl: explicitRegistryIconUrl,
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
      [
        serverEnvironment.providersValueAtom(environmentId),
        [agentIdProvider, explicitIconProvider, localProvider],
      ],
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

it("resolves ACP registry icons from branded settings in EnvironmentSubagentAvatar when provider iconUrl is absent", async () => {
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

  await expect
    .poll(() => byAgentId.container.querySelector("img")?.getAttribute("src"))
    .toBe(expectedAgentUrl);

  await using byRegistryUrl = await render(
    <RegistryContext value={seeded.registry}>
      <EnvironmentSubagentAvatar
        environmentId={environmentId}
        providerInstanceId={explicitIconInstanceId}
        driver={explicitIconProvider.driver}
        status="running"
      />
    </RegistryContext>,
  );

  await expect
    .poll(() => byRegistryUrl.container.querySelector("img")?.getAttribute("src"))
    .toBe(explicitRegistryIconUrl);
});

it("clears stale registry icons for local ACP instances in EnvironmentSubagentAvatar", async () => {
  stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));

  using seeded = makeSeededRegistry();
  await using screen = await render(
    <RegistryContext value={seeded.registry}>
      <EnvironmentSubagentAvatar
        environmentId={environmentId}
        providerInstanceId={localInstanceId}
        driver={localProvider.driver}
        status="running"
      />
    </RegistryContext>,
  );

  expect(screen.container.querySelector("img")).toBeNull();
  expect(screen.container.querySelector('[data-slot="acp-icon-fallback"]')).not.toBeNull();
});

it("uses branded ACP registry metadata in SubagentTooltipContent when providerEntries are passed", async () => {
  stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  const expectedAgentUrl = officialAcpRegistryIconUrlForAgentId("codex-acp");
  const providerEntries = brandProviderInstanceEntries(
    deriveProviderInstanceEntries([agentIdProvider]),
    settings,
  );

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

  await expect
    .poll(() => screen.container.querySelector("img")?.getAttribute("src"))
    .toBe(expectedAgentUrl);
});
