import { makeSecretProviderDefinitionRegistry } from "@t3tools/secret-provider-core/shared/definition";
import * as Bws from "@t3tools/secret-provider-bws/shared/definition";
import * as OnePassword from "@t3tools/secret-provider-onepassword/shared/definition";

export const builtInSecretProviderDefinitions = makeSecretProviderDefinitionRegistry([
  Bws.definition,
  OnePassword.definition,
]);

export { BwsSecretProviderConfig } from "@t3tools/secret-provider-bws/shared/definition";
