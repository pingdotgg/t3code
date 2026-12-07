import type {
  ContextAgentAccountProvider,
  ContextAgentDefaultModelChoice,
  ContextAgentEndpoint,
} from "@t3tools/contracts";

export const SUBSCRIPTION_NAMES = { openai: "ChatGPT", anthropic: "Claude" } as const;

/** One model of one source: a subscription's model, or a model registered on one endpoint. */
export const modelChoiceKey = (choice: {
  readonly provider: ContextAgentAccountProvider;
  readonly endpointId: string | null;
  readonly model: string;
}) => JSON.stringify([choice.provider, choice.endpointId, choice.model]);

/** Where a model runs: the subscription's name, or the endpoint's label. */
export const modelSourceName = (
  source: { readonly provider: ContextAgentAccountProvider; readonly endpointId: string | null },
  endpoints: ReadonlyArray<ContextAgentEndpoint>,
) =>
  source.provider === "openai-compatible"
    ? (endpoints.find((endpoint) => endpoint.id === source.endpointId)?.label ??
      source.endpointId ??
      "")
    : SUBSCRIPTION_NAMES[source.provider];

export const modelChoiceLabel = (
  choice: ContextAgentDefaultModelChoice,
  endpoints: ReadonlyArray<ContextAgentEndpoint>,
) => `${choice.displayName} · ${modelSourceName(choice, endpoints)}`;
