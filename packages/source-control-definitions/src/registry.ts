import { makeSourceControlDefinitionRegistry } from "@dume/source-control-core/shared/definition";
import * as GitHub from "@dume/source-control-github/shared/definition";

export const builtInSourceControlDefinitions = makeSourceControlDefinitionRegistry(
  [GitHub.definition],
  { claimChangeRequestUrlsFirst: [], recognizeRemotesIn: [GitHub.definition.kind] },
);
