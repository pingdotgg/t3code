// Static fixture path constants resolved at module load time for test suites.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

const FIXTURES_ROOT = import.meta.dirname;

export const PLUGIN_FIXTURES = {
  valid: NodePath.join(FIXTURES_ROOT, "valid-plugin"),
  incompatible: NodePath.join(FIXTURES_ROOT, "incompatible-plugin"),
  installFail: NodePath.join(FIXTURES_ROOT, "install-fail-plugin"),
  activateThrow: NodePath.join(FIXTURES_ROOT, "activate-throw-plugin"),
  unknownSlot: NodePath.join(FIXTURES_ROOT, "unknown-slot-plugin"),
  renderThrow: NodePath.join(FIXTURES_ROOT, "render-throw-plugin"),
  validV2: NodePath.join(FIXTURES_ROOT, "valid-plugin-v2"),
  m1c: NodePath.join(FIXTURES_ROOT, "m1c-plugin"),
} as const;

export type PluginFixtureKey = keyof typeof PLUGIN_FIXTURES;
