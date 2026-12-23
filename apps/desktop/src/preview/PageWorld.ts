import { getElementContext } from "react-grab/primitives";

import { installPasskeyBridge } from "./PasskeyBridge.ts";

export interface PageWorldHost {
  /** Absent when this guest has no passkey bridge. */
  readonly invokePasskey?: Parameters<typeof installPasskeyBridge>[0];
  readonly prompt: (message: string, defaultValue: string) => string | null;
}

/**
 * Runs in the page's own JavaScript world: React's fibers and `navigator.credentials` cannot be
 * reached from the isolated preload. The preload serializes this function into the page, so the
 * bundler inlines its imports (see `pageWorldFunction` in vite.config.ts), and everything it
 * returns is page-controlled data.
 */
export function installPageWorld(host: PageWorldHost) {
  if (host.invokePasskey) installPasskeyBridge(host.invokePasskey);
  // Electron replaces `prompt` with one that throws, so the window answers it instead.
  Reflect.defineProperty(window, "prompt", {
    configurable: true,
    enumerable: true,
    writable: true,
    value: function prompt(message?: unknown, defaultValue?: unknown) {
      return host.prompt(
        message === undefined ? "" : String(message),
        defaultValue === undefined ? "" : String(defaultValue),
      );
    },
  });
  // Browsers ignore close() in a tab no script opened; Electron would destroy the guest and its tab.
  window.close = () => {};
  return {
    elementContext: async (element: Element) => {
      const context = await getElementContext(element);
      return {
        selector: context.selector,
        htmlPreview: context.htmlPreview,
        componentName: context.componentName,
        styles: context.styles,
        // Fibers and elements cannot cross back to the preload, so only plain fields are passed.
        stack: context.stack?.map((frame) => ({
          functionName: frame.functionName,
          fileName: frame.fileName,
          lineNumber: frame.lineNumber,
          columnNumber: frame.columnNumber,
        })),
      };
    },
  };
}
