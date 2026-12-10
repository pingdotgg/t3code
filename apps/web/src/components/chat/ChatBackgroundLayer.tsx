import {
  clampChatBackgroundOpacity,
  clampChatBackgroundOverlay,
} from "@t3tools/contracts/settings";

import { useChatBackgroundImage } from "../../chatBackgroundImage";
import { useClientSettings } from "../../hooks/useSettings";

export function ChatBackgroundLayer() {
  const enabled = useClientSettings((settings) => settings.chatBackgroundImageEnabled);
  const rawOpacity = useClientSettings((settings) => settings.chatBackgroundOpacity);
  const rawOverlay = useClientSettings((settings) => settings.chatBackgroundOverlay);
  const { objectUrl } = useChatBackgroundImage();

  if (!enabled || objectUrl === null) {
    return null;
  }

  const opacity = clampChatBackgroundOpacity(rawOpacity) / 100;
  const overlay = clampChatBackgroundOverlay(rawOverlay) / 100;

  return (
    <div
      aria-hidden="true"
      data-chat-background-layer="true"
      className="pointer-events-none absolute inset-0 z-0 overflow-hidden bg-background"
    >
      <div
        data-chat-background-image="true"
        className="absolute inset-0 bg-cover bg-center bg-no-repeat"
        style={{
          backgroundImage: `url("${objectUrl}")`,
          opacity,
        }}
      />
      <div
        data-chat-background-overlay="true"
        className="absolute inset-0 bg-black"
        style={{ opacity: overlay }}
      />
    </div>
  );
}
