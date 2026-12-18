import type { PluginOperationError } from "@t3tools/contracts";
import { createContext, createElement, useContext, type ReactNode } from "react";

import type { FeatureOperation, FeaturePluginIdentity } from "./feature.ts";

export interface FeatureScope {
  readonly environmentId: string;
  readonly projectId: string;
  readonly threadId: string;
}

export type FeatureFailureCode = PluginOperationError["code"] | "cancelled";

export type FeatureResult<Output, Error> =
  | { readonly ok: true; readonly value: Output }
  | {
      readonly ok: false;
      readonly code: FeatureFailureCode;
      readonly retryable: boolean;
      readonly pluginError?: Error;
    };

export type FeatureAvailability =
  | { readonly available: true }
  | {
      readonly available: false;
      readonly code: "unavailable" | "incompatible" | "invalid-scope" | "forbidden";
    };

export interface FeatureInvocationOptions {
  readonly scope: FeatureScope;
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
}

export interface FeatureClient {
  readonly availability: (
    identity: FeaturePluginIdentity,
    operation: Pick<
      FeatureOperation<unknown, unknown, unknown>,
      "localId" | "version" | "scope" | "access" | "requiresCheckout"
    >,
    scope: FeatureScope,
  ) => FeatureAvailability;
  readonly invoke: <Input, Output, Error>(
    identity: FeaturePluginIdentity,
    operation: FeatureOperation<Input, Output, Error>,
    input: Input,
    options: FeatureInvocationOptions,
  ) => Promise<FeatureResult<Output, Error>>;
}

const FeatureClientContext = createContext<FeatureClient | null>(null);

export function FeatureClientProvider(props: {
  readonly client: FeatureClient;
  readonly children?: ReactNode;
}) {
  return createElement(FeatureClientContext, { value: props.client }, props.children);
}

export function useFeatureClient(): FeatureClient {
  const client = useContext(FeatureClientContext);
  if (client === null) throw new Error("Feature operations require a host feature client.");
  return client;
}
