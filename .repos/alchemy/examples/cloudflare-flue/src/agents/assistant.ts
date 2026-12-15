"use agent";
import { useModel } from "@flue/runtime";

// Model traffic goes through the Workers AI binding (`env.AI`), so the agent
// needs no provider API key.
export function Assistant() {
  useModel("cloudflare/@cf/zai-org/glm-4.7-flash");
  return "You are a terse assistant. Follow the user's formatting instructions exactly.";
}
