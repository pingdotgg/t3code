import { createThreadContextUiPlugin, runtimeIdentity } from "./client.tsx";
import { threadContextStateV1Identity } from "./identity.ts";

export const uiPlugin = createThreadContextUiPlugin(threadContextStateV1Identity);
export { runtimeIdentity };
