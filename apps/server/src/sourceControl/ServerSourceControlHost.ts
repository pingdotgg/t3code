import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { routineSpan } from "@t3tools/shared/observability";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { makeResolveMCodeCommand, mcodeCommandNeedsMoa } from "./MCodeRuntime.ts";
import {
  VcsProcessSpawnError,
  VcsUnsupportedOperationError,
  VcsDriverKind,
  isMeituanServiceEnabled,
  isSecretReference,
} from "@t3tools/contracts";

import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import { resolveSourceControlHostSecrets } from "./sourceControlHostSecrets.ts";

export const layer = Layer.effect(
  SourceControlHost.SourceControlHost,
  Effect.gen(function* () {
    const resolveMCodeCommand = yield* makeResolveMCodeCommand;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const process = yield* VcsProcess.VcsProcess;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const vcsRegistry = yield* VcsDriverRegistry.VcsDriverRegistry;
    const secrets = yield* SecretResolver.SecretResolver;
    return SourceControlHost.SourceControlHost.of({
      settings: {
        get: serverSettings.getSettings,
        getWithSecrets: (kind) =>
          serverSettings.getSettings.pipe(
            Effect.flatMap((settings) =>
              resolveSourceControlHostSecrets(secrets, settings.sourceControlHosts, kind).pipe(
                Effect.map((sourceControlHosts) =>
                  sourceControlHosts === settings.sourceControlHosts
                    ? settings
                    : { ...settings, sourceControlHosts },
                ),
              ),
            ),
          ),
        update: serverSettings.updateSettings,
      },
      process: {
        run: Effect.fn("SourceControlHost.run")(function* (
          input: SourceControlHost.SourceControlProcessInput,
        ) {
          if (input.routine === true) {
            yield* Effect.annotateCurrentSpan(routineSpan);
          }
          if (input.command === "code-cli" || input.command === "ones2") {
            const settings = yield* serverSettings.getSettings.pipe(
              Effect.mapError(
                (cause) =>
                  new VcsProcessSpawnError({
                    operation: input.operation,
                    command: input.command,
                    cwd: input.cwd,
                    cause,
                  }),
              ),
            );
            if (
              !isMeituanServiceEnabled(
                settings,
                input.command === "code-cli" ? "sourceControl" : "requirements",
              )
            )
              return yield* new VcsUnsupportedOperationError({
                operation: input.operation,
                kind: VcsDriverKind.make("git"),
                detail: "Meituan integration is disabled on this environment.",
              });
          }
          if (input.command === "code-cli") {
            const settings = yield* serverSettings.getSettings.pipe(
              Effect.mapError(
                (cause) =>
                  new VcsProcessSpawnError({
                    operation: input.operation,
                    command: input.command,
                    cwd: input.cwd,
                    cause,
                  }),
              ),
            );
            const fields = settings.sourceControlHosts.meituan;
            const clientId =
              typeof fields?.moaClientId === "string" ? fields.moaClientId.trim() : "";
            const useMoa = Boolean(clientId) && mcodeCommandNeedsMoa(input);
            const value = fields?.moaClientSecret;
            const clientSecret =
              useMoa && (typeof value === "string" || isSecretReference(value))
                ? yield* requireSettingsSecret(secrets, value).pipe(
                    Effect.mapError(
                      (cause) =>
                        new VcsProcessSpawnError({
                          operation: input.operation,
                          command: input.command,
                          cwd: input.cwd,
                          cause,
                        }),
                    ),
                  )
                : "";
            input = {
              ...input,
              env: {
                ...input.env,
                MCODE_SKIP_MOA: useMoa ? undefined : "1",
                ...(useMoa
                  ? {
                      AGENT_SSO_CLIENT_ID: clientId,
                      AGENT_SSO_CLIENT_SECRET: clientSecret,
                    }
                  : {}),
              },
            };
          }
          return yield* resolveMCodeCommand(input).pipe(Effect.flatMap(process.run));
        }),
      },
      git: {
        execute: git.execute,
        resolveCommit: git.resolveCommit,
        remotes: (cwd) =>
          vcsRegistry.resolve({ cwd }).pipe(Effect.map((handle) => handle.driver.listRemotes(cwd))),
        readConfigValue: git.readConfigValue,
        resolvePrimaryRemoteName: git.resolvePrimaryRemoteName,
        ensureRemote: git.ensureRemote,
        listLocalBranchNames: git.listLocalBranchNames,
        fetchRemoteBranch: git.fetchRemoteBranch,
        fetchRemoteTrackingBranch: git.fetchRemoteTrackingBranch,
        setBranchUpstream: git.setBranchUpstream,
        createBranch: git.createBranch,
        writeConfigValue: git.writeConfigValue,
        switchRef: git.switchRef,
      },
    });
  }),
).pipe(Layer.provide(SecretResolverLayer.layer));
