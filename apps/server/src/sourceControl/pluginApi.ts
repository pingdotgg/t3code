import { SourceControlProviderError, SourceControlProviderKind } from "@t3tools/contracts";
import * as Definition from "@t3tools/source-control-core/shared/definition";
import * as Discovery from "@t3tools/source-control-core/server/discovery";
import * as Driver from "@t3tools/source-control-core/server/driver";
import * as PullRequestChecks from "@t3tools/source-control-core/server/pullRequestChecks";
import * as PullRequestProvider from "@t3tools/source-control-core/server/PullRequestProvider";
import {
  defineSourceControlPlugin,
  SOURCE_CONTROL_PLUGIN_API_VERSION,
} from "@t3tools/source-control-core/server/plugin";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { unsupportedProvider } from "./unsupportedProvider.ts";

/**
 * What an installed plugin's factory receives. A plugin cannot import these itself: the server
 * bundles them, and a second copy of Effect would not share the server's services.
 */
export const sourceControlPluginApi = {
  apiVersion: SOURCE_CONTROL_PLUGIN_API_VERSION,
  Effect,
  Option,
  Schema,
  SourceControlProviderKind,
  SourceControlProviderError,
  Definition,
  Discovery,
  Driver,
  PullRequestChecks,
  PullRequestProvider,
  SourceControlHost,
  SourceControlProvider,
  defineSourceControlPlugin,
  unsupportedProvider,
};
