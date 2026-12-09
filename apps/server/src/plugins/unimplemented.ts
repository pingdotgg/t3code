import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class PluginCapabilityNotImplemented extends Schema.TaggedError<
  PluginCapabilityNotImplemented,
  { readonly brand: unique symbol }
>()("PluginCapabilityNotImplemented", { capability: Schema.String }) {
  override get message() {
    return `${this.capability}: 未实现`;
  }
}

export const unimplemented = (capability: string) =>
  Effect.fail(new PluginCapabilityNotImplemented({ capability }));
