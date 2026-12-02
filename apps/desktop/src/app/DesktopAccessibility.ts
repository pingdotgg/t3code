export const ACCESSIBILITY_LAUNCH_FLAGS = [
  "--accessibility",
  "--force-renderer-accessibility",
] as const;

const ACCESSIBILITY_ENABLED_ENVIRONMENT_KEY = "ACCESSIBILITY_ENABLED";
const RENDERER_ACCESSIBILITY_SWITCH = "force-renderer-accessibility";

export function requestsRendererAccessibility(argv: readonly string[]): boolean {
  return argv.some((argument) =>
    (ACCESSIBILITY_LAUNCH_FLAGS as readonly string[]).includes(argument),
  );
}

/**
 * Chromium only exposes its accessibility tree to Linux assistive technology when
 * ACCESSIBILITY_ENABLED is set. Renderers inherit this process's environment, so set it
 * before they start; the switch covers the platforms that ignore the variable.
 */
export function enableRendererAccessibility(input: {
  readonly argv: readonly string[];
  readonly environment: NodeJS.ProcessEnv;
  readonly appendSwitch: (switchName: string) => void;
}): boolean {
  if (!requestsRendererAccessibility(input.argv)) return false;

  input.environment[ACCESSIBILITY_ENABLED_ENVIRONMENT_KEY] = "1";
  input.appendSwitch(RENDERER_ACCESSIBILITY_SWITCH);
  return true;
}
