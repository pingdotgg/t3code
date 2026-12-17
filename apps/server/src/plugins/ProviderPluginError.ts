import * as Schema from "effect/Schema";

export class ProviderPluginError extends Schema.TaggedError<ProviderPluginError>()(
  "ProviderPluginError",
  {
    stage: Schema.Literals(["selection", "compatibility", "load", "exports", "ownership"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Provider plugin initialization failed during ${this.stage}.`;
  }
}
