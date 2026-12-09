import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { DEFAULT_PREFERENCES, type Preferences } from "../state/preferences.logic.ts";

vi.mock("nitro-ui-core", () => ({ Platform: { OS: "ios" } }));
vi.mock("nitro-ui-renderer", () => ({ setDefaultTextFonts: () => {} }));
vi.mock("../platform/native.ts", () => ({ t3Platform: () => ({ registerFontAsset: () => {} }) }));
vi.mock("../state/registry.ts", () => ({ appAtomRegistry: AtomRegistry.make() }));
vi.mock("../state/preferences.ts", () => ({
  preferencesAtom: Atom.make<Preferences>(DEFAULT_PREFERENCES).pipe(Atom.keepAlive),
}));

const { appearanceTypographyAtom } = await import("./fonts.ts");
const { preferencesAtom } = await import("../state/preferences.ts");
const { appAtomRegistry } = await import("../state/registry.ts");

it("turns each custom font size on when it saves the size already shown", () => {
  const shown = appAtomRegistry.get(appearanceTypographyAtom).appearance;
  const code = { ...DEFAULT_PREFERENCES, codeFontSize: shown.codeFontSize };
  appAtomRegistry.set(preferencesAtom, code);
  expect(appAtomRegistry.get(appearanceTypographyAtom).appearance.isCodeFontSizeCustom).toBe(true);
  appAtomRegistry.set(preferencesAtom, { ...code, terminalFontSize: shown.terminalFontSize });
  expect(appAtomRegistry.get(appearanceTypographyAtom).appearance.isTerminalFontSizeCustom).toBe(
    true,
  );
});
