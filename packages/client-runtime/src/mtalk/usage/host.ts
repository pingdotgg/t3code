import type { EnvironmentId } from "@t3tools/contracts";

export function usageHostWriter(
  presentations: ReadonlyMap<
    EnvironmentId,
    {
      readonly connection: { readonly phase: string };
      readonly serverConfig: { readonly mtalkUsageHostWritable?: boolean } | null;
    }
  >,
  allowed: (id: EnvironmentId) => boolean,
  preferred: EnvironmentId | null = null,
) {
  const eligible = (id: EnvironmentId) => {
    const presentation = presentations.get(id);
    return (
      presentation?.connection.phase === "connected" &&
      presentation.serverConfig?.mtalkUsageHostWritable === true &&
      allowed(id)
    );
  };
  return preferred && eligible(preferred)
    ? preferred
    : ([...presentations.keys()].find(eligible) ?? null);
}
