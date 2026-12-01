import {
  AuthEnvironmentMaintainScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceEnvironmentVariableName,
  ProviderInstanceId,
  SecretProviderId,
  SecretProviderKind,
  type AuthEnvironmentScope,
  type PluginManifest,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeProviderToolActions } from "./ProviderToolActions.ts";

const id = ProviderInstanceId.make("work");
const driver = ProviderDriverKind.make("opencode");
const vault = SecretProviderId.make("personal");
const name = ProviderInstanceEnvironmentVariableName.make("OPENROUTER_API_KEY");
const ref = { provider: vault, reference: "op://personal/OpenRouter/key" };
const manifest: PluginManifest = {
  apiVersion: 1,
  id: "provider-tools",
  name: "Provider tools",
  version: "1",
  contributes: { providerTools: { accountSync: true, crossProviderSkills: true } },
};
const target = { pluginId: manifest.id, instanceId: id };
const provider: ServerProvider = {
  instanceId: id,
  driver,
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-01T00:00:00.000Z",
  slashCommands: [],
  skills: [{ name: "review", path: "/skills/review/SKILL.md", enabled: true }],
  models: [],
};

const makeSettings = (
  initial: ServerSettings,
  scopes: ReadonlyArray<AuthEnvironmentScope> = [
    AuthEnvironmentMaintainScope,
    AuthProvidersManageScope,
    AuthSettingsWriteScope,
  ],
) => {
  let current = initial;
  const { exportAccount, importAccount, listSkills, setSkill } = makeProviderToolActions({
    plugins: { listEnabled: Effect.succeed([manifest]) },
    providers: { getProviders: Effect.succeed([provider]) },
    settings: {
      getSettings: Effect.sync(() => current),
      updateProviderInstance: (mutation) =>
        Effect.sync(() => {
          if (mutation.operation === "create") {
            current = {
              ...current,
              providerInstances: {
                ...current.providerInstances,
                [mutation.instanceId]: mutation.instance,
              },
            };
          }
          return current;
        }),
      updateSettings: (patch) =>
        Effect.sync(() => {
          current = applyServerSettingsPatch(current, patch);
          return current;
        }),
    },
    scopes,
  });
  return { exportAccount, importAccount, listSkills, setSkill, read: () => current };
};

it.effect("copies only portable references to an environment with the matching vault", () =>
  Effect.gen(function* () {
    const source = makeSettings({
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [id]: {
          driver,
          config: { binaryPath: "/machine-only", customModels: ["custom"] },
          environment: [
            { name, sensitive: true, value: ref },
            {
              name: ProviderInstanceEnvironmentVariableName.make("OTHER_API_KEY"),
              sensitive: true,
              value: "local-literal",
            },
          ],
        },
      },
    });
    const profile = yield* source.exportAccount(target);
    assert.deepEqual(profile, {
      driver,
      customModels: ["custom"],
      environment: [{ name, secret: ref }],
    });
    const destination = makeSettings({
      ...DEFAULT_SERVER_SETTINGS,
      secretProviders: {
        [vault]: { kind: SecretProviderKind.make("one_password"), label: "Personal", config: {} },
      },
    });
    yield* destination.importAccount({ ...target, profile });
    assert.deepInclude(destination.read().providerInstances[id], {
      driver,
      enabled: false,
      config: { customModels: ["custom"] },
      environment: [{ name, sensitive: true, value: ref }],
    });
  }),
);

it.effect("switches off a skill across the provider catalog and can re-enable it", () =>
  Effect.gen(function* () {
    const server = makeSettings(DEFAULT_SERVER_SETTINGS);
    const list = server.listSkills(manifest.id);
    assert.isTrue((yield* list)[0]?.enabled);
    yield* server.setSkill({ pluginId: manifest.id, skill: "review", enabled: false });
    assert.isFalse((yield* list)[0]?.enabled);
    yield* server.setSkill({ pluginId: manifest.id, skill: "review", enabled: true });
    assert.isTrue((yield* list)[0]?.enabled);
  }),
);

it.effect("requires maintenance and provider grants independently on each transfer endpoint", () =>
  Effect.gen(function* () {
    const source = makeSettings(DEFAULT_SERVER_SETTINGS, [AuthProvidersManageScope]);
    const sourceFailure = yield* source.exportAccount(target).pipe(Effect.flip);
    assert.equal(sourceFailure._tag, "EnvironmentAuthorizationError");
    const destination = makeSettings(DEFAULT_SERVER_SETTINGS, [AuthEnvironmentMaintainScope]);
    const destinationFailure = yield* destination
      .importAccount({
        ...target,
        profile: { driver, environment: [] },
      })
      .pipe(Effect.flip);
    assert.equal(destinationFailure._tag, "EnvironmentAuthorizationError");
  }),
);
