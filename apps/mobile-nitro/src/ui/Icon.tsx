import { type ColorValue, Image, MaskedView, View } from "react-nitro-renderer";
import { ImageFactory } from "react-nitro-renderer/hybrids";

const symbols = new Map<string, ReturnType<typeof ImageFactory.loadFromSymbol>>();

function symbol(name: string) {
  let image = symbols.get(name);
  if (image === undefined) {
    image = ImageFactory.loadFromSymbol(name);
    symbols.set(name, image);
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
  return (
    <MaskedView
      layout={{ width: size, height: size }}
      maskElement={
        <Image
          image={symbol(props.name)}
          resizeMode="contain"
          layout={{ width: size, height: size }}
        />
      }
    >
      <View layout={{ width: size, height: size }} style={{ background: props.color }} />
    </MaskedView>
  );
}
