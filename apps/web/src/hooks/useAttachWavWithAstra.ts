import * as Schema from "effect/Schema";
import { useLocalStorage } from "./useLocalStorage";

export function useAttachWavWithAstra() {
  return useLocalStorage("t3code.attachWavWithAstra", true, Schema.Boolean);
}
