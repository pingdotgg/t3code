import { useAtomValue } from "@effect/atom-react";
import { environmentPresentations } from "~/state/presentation";

export function useConnectedTvProviderPresentations() {
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  return new Map([...presentations].filter(([, host]) => host.connection.phase === "connected"));
}
