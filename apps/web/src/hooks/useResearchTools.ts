import * as Schema from "effect/Schema";
import { useLocalStorage } from "./useLocalStorage";

export function useDeveloperTools() {
  return useLocalStorage("kepler.developerTools", false, Schema.Boolean);
}
