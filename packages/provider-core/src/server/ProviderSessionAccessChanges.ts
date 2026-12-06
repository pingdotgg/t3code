import type { ProviderInstanceId, RunId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";

export class ProviderSessionAccessChanges extends Context.Service<
  ProviderSessionAccessChanges,
  PubSub.PubSub<{
    readonly instanceId: ProviderInstanceId;
    readonly nativeId: string;
    readonly queuedAtDenial: ReadonlySet<RunId> | "unavailable" | null;
    readonly isSessionAccessDenied: (nativeId: string) => boolean;
  }>
>()("@t3tools/provider-core/server/ProviderSessionAccessChanges") {}

export const layer = Layer.effect(ProviderSessionAccessChanges, PubSub.unbounded());
