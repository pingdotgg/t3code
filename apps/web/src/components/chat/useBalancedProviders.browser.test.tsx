import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { useBalancedProviders } from "./useBalancedProviders";

const a = EnvironmentId.make("machine-a");
const b = EnvironmentId.make("machine-b");
const projectId = ProjectId.make("project");
const openCode = ProviderInstanceId.make("opencode");

const provider = (instanceId: string, ...slugs: string[]): ServerProvider => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver: ProviderDriverKind.make(instanceId),
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated" },
  version: null,
  checkedAt: "2026-11-10T01:00:00.000Z",
  models: slugs.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
  slashCommands: [],
  skills: [],
});

type Input = Parameters<typeof useBalancedProviders>[0];

/** A draft on machine A, whose project machine B also has. */
function input(
  settingsOnA: Partial<typeof DEFAULT_UNIFIED_SETTINGS>,
  overrides: Partial<Input>,
): Input {
  const settings = {
    ...DEFAULT_UNIFIED_SETTINGS,
    providerInstances: {
      [openCode]: { driver: ProviderDriverKind.make("opencode"), enabled: true },
    },
  };
  return {
    local: [provider("codex", "shared"), provider("opencode", "ajax")],
    localEnvironmentId: a,
    balanced: true,
    logicalProjectEnvironments: [a, b].map((environmentId) => ({
      environmentId,
      projectId,
      label: environmentId,
      isPrimary: environmentId === a,
      machine: "desktop",
    })),
    environmentById: new Map(
      [a, b].map((id) => [
        id,
        {
          connection: { phase: "connected" as const },
          serverConfig: { settings: id === a ? { ...settings, ...settingsOnA } : settings },
        },
      ]),
    ),
    providersByEnvironment: new Map([[b, [provider("opencode", "zen")]]]),
    loadBalancingWeights: {},
    referencedThreadContexts: [],
    ...overrides,
  };
}

function Probe(props: { input: Input }) {
  const { providers, runElsewhere } = useBalancedProviders(props.input);
  return (
    <output>
      {providers
        .map((entry) => `${entry.instanceId}: ${entry.models.map((model) => model.slug).join(" ")}`)
        .join(", ")}
      {runElsewhere ? ` (elsewhere: ${[...runElsewhere].join(" ")})` : ""}
    </output>
  );
}

const offered = async (value: Input) => {
  const screen = await render(
    <AppAtomRegistryProvider>
      <Probe input={value} />
    </AppAtomRegistryProvider>,
  );
  return { screen, text: () => screen.container.querySelector("output")?.textContent };
};

it("offers what the other machine lists next to the draft machine's own", async () => {
  const { screen, text } = await offered(input({}, {}));
  await using _screen = screen;
  expect(text()).toBe("codex: shared, opencode: ajax zen");
});

it("leaves out models of an instance the project switches off on the draft's machine", async () => {
  const { screen, text } = await offered(
    input(
      {
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [openCode]: { enabled: false } } },
        },
      },
      {},
    ),
  );
  await using _screen = screen;
  expect(text()).toBe("codex: shared, opencode: zen (elsewhere: opencode)");
});

it("leaves out a machine that cannot read a thread the draft references", async () => {
  const { screen, text } = await offered(
    input(
      {},
      {
        referencedThreadContexts: [
          threadContextRecord(scopeThreadRef(a, ThreadId.make("thread-on-a")), "On A"),
        ],
      },
    ),
  );
  await using _screen = screen;
  expect(text()).toBe("codex: shared, opencode: ajax");
});
