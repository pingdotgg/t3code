import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  CHAT_CUSTOM_WIDTH_STEP_REM,
  MAX_CHAT_CUSTOM_WIDTH_REM,
  MIN_CHAT_CUSTOM_WIDTH_REM,
  type ChatWidth,
} from "@t3tools/contracts/settings";
import { msg, T, useGT, useMessages, type Msg } from "gt-react";
import { MoveHorizontalIcon } from "lucide-react";
import type { CSSProperties } from "react";

import { updateClientSettings, useClientSettings } from "../hooks/useSettings";
import { cn } from "../lib/utils";
import { ThreadDetailsControl } from "../components/chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "../components/chat/ThreadDetailsSection";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "../components/chat/threadDetailsPanelStyles";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../components/ui/menu";
import {
  clampChatCustomWidthRem,
  initialCustomWidthRemForPreset,
  resolveEffectiveThreadChatWidth,
  useThreadChatWidthOverride,
  useThreadChatWidthStore,
} from "./threadChatWidthStore";

const THREAD_CHAT_WIDTH_LABELS: Record<ChatWidth, string | Msg> = {
  comfortable: msg("Comfortable"),
  wide: msg("Wide"),
  full: msg({ context: "chat width" })`Full`,
  custom: msg({ context: "chat width" })`Custom`,
};

const CHAT_WIDTH_OPTIONS: ReadonlyArray<ChatWidth> = ["comfortable", "wide", "full", "custom"];

export function ThreadDetailsChatWidth({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const appChatWidth = useClientSettings((settings) => settings.chatWidth);
  const appChatCustomWidthRem = useClientSettings((settings) => settings.chatCustomWidthRem);
  const fontSizeInterface = useClientSettings((settings) => settings.fontSizeInterface);
  const override = useThreadChatWidthOverride(threadRef);
  const setThreadChatWidth = useThreadChatWidthStore((state) => state.setThreadChatWidth);
  const clearThreadChatWidth = useThreadChatWidthStore((state) => state.clearThreadChatWidth);

  const appDefault = {
    chatWidth: appChatWidth,
    chatCustomWidthRem: appChatCustomWidthRem,
  };
  const effective = resolveEffectiveThreadChatWidth(appDefault, override);
  const currentLabel = m(THREAD_CHAT_WIDTH_LABELS[effective.chatWidth]);
  const pixels = Math.round(effective.chatCustomWidthRem * fontSizeInterface);
  const pixelsLabel = gt`${{ pixels }} px`;
  const sliderRatio =
    (effective.chatCustomWidthRem - MIN_CHAT_CUSTOM_WIDTH_REM) /
    (MAX_CHAT_CUSTOM_WIDTH_REM - MIN_CHAT_CUSTOM_WIDTH_REM);
  const sliderStyle = {
    "--settings-slider-progress": `${sliderRatio * 100}%`,
    "--settings-slider-fill-offset": `${0.5 - sliderRatio}rem`,
  } as CSSProperties;

  const handleSelectMode = (value: string) => {
    if (value !== "comfortable" && value !== "wide" && value !== "full" && value !== "custom") {
      return;
    }
    if (value === "custom") {
      const nextRem =
        override?.chatCustomWidthRem !== undefined
          ? clampChatCustomWidthRem(override.chatCustomWidthRem)
          : initialCustomWidthRemForPreset(effective.chatWidth, appChatCustomWidthRem);
      setThreadChatWidth(
        threadRef,
        { chatWidth: "custom", chatCustomWidthRem: nextRem },
        appDefault,
      );
      return;
    }
    setThreadChatWidth(threadRef, { chatWidth: value }, appDefault);
  };

  const handleSliderChange = (value: number) => {
    if (!Number.isFinite(value)) return;
    setThreadChatWidth(
      threadRef,
      { chatWidth: "custom", chatCustomWidthRem: clampChatCustomWidthRem(value) },
      appDefault,
    );
  };

  const handleSetAsDefault = () => {
    updateClientSettings(
      effective.chatWidth === "custom"
        ? { chatWidth: "custom", chatCustomWidthRem: effective.chatCustomWidthRem }
        : { chatWidth: effective.chatWidth },
    );
    clearThreadChatWidth(threadRef);
  };

  const handleReset = () => {
    clearThreadChatWidth(threadRef);
  };

  return (
    <ThreadDetailsSection
      headingId="thread-details-chat-width-heading"
      title={gt`Chat width`}
      showHeading={false}
      separated={false}
    >
      <div className="flex flex-col">
        <Menu>
          <MenuTrigger
            render={<ThreadDetailsControl part="select" />}
            aria-label={gt`Chat width: ${{ mode: currentLabel }}`}
          >
            <MoveHorizontalIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
            <span className={cn("min-w-0 flex-1 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
              <T>Width</T>
            </span>
            <span className="shrink-0 text-xs font-normal text-muted-foreground tabular-nums">
              {currentLabel}
            </span>
          </MenuTrigger>
          <MenuPopup align="start" side="bottom" className="w-(--anchor-width)">
            <MenuRadioGroup value={effective.chatWidth} onValueChange={handleSelectMode}>
              {CHAT_WIDTH_OPTIONS.map((option) => (
                <MenuRadioItem key={option} value={option} closeOnClick>
                  {m(THREAD_CHAT_WIDTH_LABELS[option])}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuPopup>
        </Menu>

        {effective.chatWidth === "custom" ? (
          <div className="flex items-center gap-2.5 px-2.5 pt-1.5 pb-0.5">
            <input
              aria-label={gt`Custom chat width`}
              aria-valuetext={pixelsLabel}
              className="settings-slider min-w-0 flex-1"
              max={MAX_CHAT_CUSTOM_WIDTH_REM}
              min={MIN_CHAT_CUSTOM_WIDTH_REM}
              onChange={(event) => handleSliderChange(Number(event.currentTarget.value))}
              step={CHAT_CUSTOM_WIDTH_STEP_REM}
              style={sliderStyle}
              type="range"
              value={effective.chatCustomWidthRem}
            />
            <output className="min-w-13 shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-center font-mono text-2xs font-medium tabular-nums text-foreground">
              {pixelsLabel}
            </output>
          </div>
        ) : null}

        {effective.isOverridden ? (
          <div className="mt-1 flex items-center justify-between gap-1.5 px-2">
            <ThreadDetailsControl
              part="meta"
              tone="primary"
              onClick={handleSetAsDefault}
              title={gt`Use this width as the default for all threads`}
            >
              <T>Set as default</T>
            </ThreadDetailsControl>
            <ThreadDetailsControl
              part="meta"
              tone="muted"
              onClick={handleReset}
              title={gt`Revert this thread to the app default`}
            >
              <T>Reset</T>
            </ThreadDetailsControl>
          </div>
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}
