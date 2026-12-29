import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { type M, msg } from "gt-react-native";

export const saveFailure = (result: Parameters<typeof squashAtomCommandFailure>[0], m: M) => {
  const error = squashAtomCommandFailure(result);
  return error instanceof Error ? error.message : m(msg("The settings could not be saved."));
};
