import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import { CoreLicenseEntry } from "../../domain/settings/CoreSettingsDomain.ts";
import { LicenseManifestError, SettingsCoreApi } from "../../services/SettingsCoreApi.ts";

/** The open-source licenses the app ships, from its bundled manifest. It never changes at runtime. */
export class GetLicenses extends Query.Service<GetLicenses>()("settingsCore/GetLicenses", {
  success: Schema.Array(CoreLicenseEntry),
  error: LicenseManifestError,
  staleTime: "Infinity",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const settings = yield* SettingsCoreApi;
      return () => settings.licenses;
    }),
  );
}
