import { Image } from "expo-image";
import { useState } from "react";

import { SymbolView } from "./ui/AppSymbol";

/** As on web: the MCP server's own icon, else a globe for an address or a terminal for a command. */
export function McpServerIcon(props: {
  readonly icon: string | undefined;
  readonly command: boolean;
}) {
  const { icon } = props;
  const [failed, setFailed] = useState<string | null>(null);
  if (icon !== undefined && icon !== failed) {
    return (
      <Image
        source={{ uri: icon }}
        contentFit="contain"
        style={{ width: 20, height: 20, borderRadius: 4 }}
        onError={() => setFailed(icon)}
      />
    );
  }
  return (
    <SymbolView
      name={props.command ? "terminal" : "globe"}
      size={20}
      tintColorClassName="accent-icon-muted"
      type="monochrome"
    />
  );
}
