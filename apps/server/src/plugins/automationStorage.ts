// @effect-diagnostics-next-line nodeBuiltinImport:off -- The installer and worker loader share this pure path calculation.
import * as NodePath from "node:path";

export const MAX_AUTOMATION_BYTES = 256 * 1024;

export const automationDirectory = (stateDir: string, pluginId: string) =>
  NodePath.join(stateDir, "plugin-automation", pluginId);
