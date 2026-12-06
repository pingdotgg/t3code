import { useId } from "react";
import { Defs, LinearGradient, Path, Stop, Svg } from "react-native-svg";

import { modelBrand } from "../features/threads/model-preset-switcher";
import { ProviderIcon } from "./ProviderIcon";

function GeminiMark(props: { readonly size: number }) {
  const gradientId = useId();
  return (
    <Svg width={props.size} height={props.size} viewBox="0 0 24 24" fill="none">
      <Defs>
        <LinearGradient
          id={gradientId}
          x1="3"
          y1="21"
          x2="21"
          y2="3"
          gradientUnits="userSpaceOnUse"
        >
          <Stop offset="0" stopColor="#1C7DFF" />
          <Stop offset="0.52" stopColor="#1C69FF" />
          <Stop offset="1" stopColor="#B07CFF" />
        </LinearGradient>
      </Defs>
      <Path
        fill={`url(#${gradientId})`}
        d="M12 0C12.6 6.3 17.7 11.4 24 12C17.7 12.6 12.6 17.7 12 24C11.4 17.7 6.3 12.6 0 12C6.3 11.4 11.4 6.3 12 0Z"
      />
    </Svg>
  );
}

/** The model maker's logo (OpenAI, Anthropic, Google), else the provider that runs it. */
export function ModelBrandIcon(props: {
  readonly model: string;
  readonly driver: string | undefined;
  readonly iconUrl?: string | null | undefined;
  readonly size?: number;
}) {
  const size = props.size ?? 20;
  switch (modelBrand(props.model, props.driver)) {
    case "google":
      return <GeminiMark size={size} />;
    case "anthropic":
      return <ProviderIcon provider="claudeAgent" size={size} />;
    case "openai":
      return <ProviderIcon provider="codex" size={size} />;
    default:
      return <ProviderIcon provider={props.driver} iconUrl={props.iconUrl} size={size} />;
  }
}
