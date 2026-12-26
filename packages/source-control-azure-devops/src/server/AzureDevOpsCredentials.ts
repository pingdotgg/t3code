import { SettingsSecretUnresolvedError } from "@t3tools/contracts/settingsSecretValue";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import { readSourceControlHostSettings } from "@t3tools/source-control-core/shared/definition";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as AzureDevOpsClient from "../shared/definition.ts";
import { azureDevOpsOrganizationKey } from "../shared/organization.ts";

/**
 * Tokens the user saved per organization in Source Control settings. A saved token replaces
 * `AZURE_DEVOPS_EXT_PAT` and the `az login` accounts for its organization only.
 * A saved secret that cannot be read fails rather than passing for no token, so nothing falls
 * back to another account.
 */
export class AzureDevOpsCredentials extends Context.Service<
  AzureDevOpsCredentials,
  {
    /** The token saved for the organization a URL or git remote belongs to. */
    readonly savedToken: (
      urlOrRemote: string,
    ) => Effect.Effect<Option.Option<Redacted.Redacted<string>>, SettingsSecretUnresolvedError>;
  }
>()("@t3tools/source-control-azure-devops/server/AzureDevOpsCredentials") {}

/** @public */
export const make = Effect.gen(function* () {
  const host = yield* SourceControlHost.SourceControlHost;
  const kind = AzureDevOpsClient.definition.kind;

  return AzureDevOpsCredentials.of({
    savedToken: Effect.fn("AzureDevOpsCredentials.savedToken")(function* (urlOrRemote) {
      const organization = azureDevOpsOrganizationKey(urlOrRemote);
      if (organization === null) return Option.none();

      const provider = "settings";
      const stored = yield* host.settings.getStored.pipe(
        Effect.mapError((cause) => new SettingsSecretUnresolvedError({ provider, cause })),
      );
      const tokens = stored.sourceControlHosts[kind]?.tokens;
      if (tokens === undefined) return Option.none();
      if (tokens === null || typeof tokens !== "object" || Array.isArray(tokens)) {
        return yield* new SettingsSecretUnresolvedError({ provider });
      }
      // Decode only the matching entry, including keys written by hand before normalization.
      const entry = Object.entries(tokens).findLast(
        ([key]) => key.trim().toLowerCase() === organization,
      );
      if (entry === undefined) return Option.none();
      const token = readSourceControlHostSettings(AzureDevOpsClient.settings, {
        tokens: { [organization]: entry[1] },
      }).tokens[organization];
      if (token === undefined) return yield* new SettingsSecretUnresolvedError({ provider });
      if (token === "") return Option.none();

      const resolved = (yield* host.settings.resolveSecret(
        { kind, field: "tokens", key: organization },
        token,
      )).trim();
      if (resolved === "") {
        return yield* new SettingsSecretUnresolvedError({ provider: "secret store" });
      }
      return Option.some(Redacted.make(resolved));
    }),
  });
});

export const layer = Layer.effect(AzureDevOpsCredentials, make);
