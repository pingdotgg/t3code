import type { PluginOperationDeclaration } from "@t3tools/contracts";
import type * as Schema from "effect/Schema";

export interface FeatureOperation<Input, Output, Error> extends PluginOperationDeclaration {
  /** The host must authorize and bind the thread's checkout before running this operation. */
  readonly requiresCheckout?: true;
  readonly input: Schema.Codec<Input, unknown>;
  readonly output: Schema.Codec<Output, unknown>;
  readonly error: Schema.Codec<Error, unknown>;
}

export function defineFeatureOperation<Input, Output, Error>(
  definition: FeatureOperation<Input, Output, Error>,
): FeatureOperation<Input, Output, Error> {
  return Object.freeze(definition);
}

export interface FeaturePluginIdentity {
  readonly pluginId: string;
  readonly releaseId: string;
  readonly hostApiVersion: string;
}
