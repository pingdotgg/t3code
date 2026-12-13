import type { VoiceInputState } from "@t3tools/client-runtime/voice-input";
import { useMessages } from "gt-react";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { resolveSpeechPresentation } from "./ComposerSpeechButton";

it.each(["en", "zh-CN"] as const)(
  "localizes speech phases and download progress in %s",
  async (language) => {
    const snapshots = new Map<string, ReturnType<typeof resolveSpeechPresentation>>();
    const phases: VoiceInputState["phase"][] = [
      "preparing",
      "recording",
      "transcribing",
      "post-processing",
    ];
    function Probe() {
      const resolve = useMessages();
      for (const phase of phases) {
        snapshots.set(
          phase,
          resolveSpeechPresentation({ phase, error: null, errorAction: null }, null, resolve),
        );
      }
      snapshots.set(
        "download",
        resolveSpeechPresentation(
          { phase: "preparing", error: null, errorAction: null },
          { downloaded: 1, total: 4 },
          resolve,
        ),
      );
      snapshots.set(
        "error-default",
        resolveSpeechPresentation(
          { phase: "error", error: null, errorAction: null },
          null,
          resolve,
        ),
      );
      snapshots.set(
        "error-custom",
        resolveSpeechPresentation(
          { phase: "error", error: "gateway says: retry", errorAction: null },
          null,
          resolve,
        ),
      );
      snapshots.set(
        "idle",
        resolveSpeechPresentation({ phase: "idle", error: null, errorAction: null }, null, resolve),
      );
      return null;
    }

    await using _screen = await render(<Probe />, {
      locale: language === "zh-CN" ? "zh" : "en",
      router: false,
    });

    const expected =
      language === "en"
        ? ["Starting…", "Recording", "Transcribing…", "Cleaning up…"]
        : ["正在启动…", "正在录音", "正在转写…", "正在整理转写结果…"];
    for (const [index, phase] of phases.entries()) {
      expect(snapshots.get(phase)).toEqual({ status: expected[index], active: true });
    }
    expect(snapshots.get("download")).toEqual({
      status: language === "en" ? "Downloading model 25%" : "正在下载模型 25%",
      active: true,
    });
    expect(snapshots.get("error-default")).toEqual({
      status: language === "en" ? "Voice input failed" : "语音输入失败",
      active: false,
    });
    expect(snapshots.get("error-custom")).toEqual({
      status: "gateway says: retry",
      active: false,
    });
    expect(snapshots.get("idle")).toEqual({ status: null, active: false });
  },
);
