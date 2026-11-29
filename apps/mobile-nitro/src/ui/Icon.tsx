import { type ColorValue, Image, MaskedView, View } from "react-nitro-renderer";
import { ImageFactory } from "react-nitro-renderer/hybrids";

const symbols = new Map<string, ReturnType<typeof ImageFactory.loadFromSymbol>>();

// Names reach here from shared data too (activity kinds, provider glyphs), and some are app glyph
// names rather than SF Symbols. A miss throws inside render and would take the whole app down.
const FALLBACK_SYMBOL = "circle.dashed";
const ALIASES: Record<string, string> = {
  "pull-request": "arrow.triangle.pull",
  "git.issue": "smallcircle.filled.circle",
};

type SymbolImage = ReturnType<typeof ImageFactory.loadFromSymbol>;

function symbol(name: string): SymbolImage | undefined {
  let image = symbols.get(name);
  if (image === undefined) {
    try {
      image = ImageFactory.loadFromSymbol(ALIASES[name] ?? name);
    } catch {
      console.warn(`Icon: no SF Symbol named "${name}"`);
      image = name === FALLBACK_SYMBOL ? undefined : symbol(FALLBACK_SYMBOL);
    }
    if (image !== undefined) symbols.set(name, image);
  }
  return image;
}

/** An SF Symbol in any color: the symbol masks a filled view, since `Image` takes no tint. */
export function Icon(props: {
  /** An SF Symbol name. */
  readonly name: string;
  readonly size?: number;
  readonly color: ColorValue;
}) {
  const size = props.size ?? 18;
  const image = symbol(props.name);
  if (image === undefined) return <View layout={{ width: size, height: size }} />;
  return (
    <MaskedView
      layout={{ width: size, height: size }}
      maskElement={
        <Image image={image} resizeMode="contain" layout={{ width: size, height: size }} />
      }
    >
      <View layout={{ width: size, height: size }} style={{ background: props.color }} />
    </MaskedView>
  );
}
