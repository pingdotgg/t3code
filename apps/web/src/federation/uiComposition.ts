import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";

const emptyComposition = createComposerUiRegistry({ format: 1, plugins: [] });
let composition = emptyComposition;

export function getUiComposition() {
  return composition;
}

export function hasUiComposition() {
  return composition !== emptyComposition;
}

export function installUiComposition(registry: ReturnType<typeof createComposerUiRegistry>) {
  const previous = composition;
  composition = registry;
  if (previous !== emptyComposition) previous.dispose();
  return () => {
    if (composition === registry) composition = emptyComposition;
    registry.dispose();
  };
}
