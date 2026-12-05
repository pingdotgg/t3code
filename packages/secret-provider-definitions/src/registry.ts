import { makeSecretProviderDefinitionRegistry } from "@l3tools/secret-provider-core/shared/definition";
import * as OnePassword from "@l3tools/secret-provider-onepassword/shared/definition";

export const builtInSecretProviderDefinitions = makeSecretProviderDefinitionRegistry([
  OnePassword.definition,
]);
