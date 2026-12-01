import { playwright } from "vite-plus/test/browser-playwright";
import type { Plugin } from "vite-plus";

const reconnectAndReload =
  /console\.log\(`\[vite\] server connection lost\. Polling for restart\.\.\.`\);\s*const socket = payload\.data\.webSocket;\s*const url = new URL\(socket\.url\);\s*url\.search = "";\s*await waitForSuccessfulPing\(url\.href\);\s*location\.reload\(\);/;

export function keepBrowserTestPage() {
  const oneShotClients = new WeakSet<object>();
  const provider = playwright();
  const plugin: Plugin = {
    name: "t3code:keep-browser-test-page",
    enforce: "post",
    transform(code, id) {
      if (!id.endsWith("/vite/client/client.mjs") || !oneShotClients.has(this.environment)) return;
      // Vite's disconnect handler reloads even with HMR off, tearing down Vitest's separate RPC.
      if (!reconnectAndReload.test(code)) {
        this.error("Vite's HMR disconnect handler changed; recheck the one-shot browser guard.");
      }
      return code.replace(
        reconnectAndReload,
        'console.debug("[vite] HMR disconnected; keeping the one-shot browser test page.");',
      );
    },
  };
  return {
    plugin,
    provider: {
      ...provider,
      providerFactory(project: Parameters<typeof provider.providerFactory>[0]) {
        // In a workspace, watch is resolved on Vitest, not on the project's Vite config.
        const client = project.vite.environments.client;
        if (client && !project.vitest.config.watch) oneShotClients.add(client);
        return provider.providerFactory(project);
      },
    } satisfies typeof provider,
  };
}
