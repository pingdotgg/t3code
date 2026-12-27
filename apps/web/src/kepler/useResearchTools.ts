import * as Schema from "effect/Schema";
import { useLocalStorage } from "../hooks/useLocalStorage";

export function useDeveloperTools() {
  return useLocalStorage("kepler.developerTools", false, Schema.Boolean);
}
