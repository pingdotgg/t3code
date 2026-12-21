import { it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import {
  CueIntroSplashDialog,
  type CueIntroSplashStep,
} from "../components/onboarding/CueIntroSplashDialog";
import { captureUiStateSheet, type UiState } from "./uiStateSheet";

async function copyPopup(popup: HTMLElement, cell: HTMLElement): Promise<void> {
  await Promise.all(
    [...popup.getAnimations({ subtree: true })].map((animation) =>
      animation.finished.catch(() => undefined),
    ),
  );
  const copy = popup.cloneNode(true) as HTMLElement;
  for (const property of ["position", "top", "bottom", "left", "right"]) {
    copy.style.removeProperty(property);
  }
  cell.querySelector("[data-popup-copy]")!.append(copy);
}

function makeStepState(name: string, initialStep: CueIntroSplashStep): UiState {
  return {
    name,
    render: () => (
      <div className="w-[720px] p-4">
        <div data-popup-copy="" />
        <CueIntroSplashDialog
          open
          initialStep={initialStep}
          onDismiss={() => undefined}
          onOpenBots={() => undefined}
        />
      </div>
    ),
    setup: () => () => undefined,
    settle: async (cell) => {
      const popup = await vi.waitFor(() => {
        const found = [
          ...document.querySelectorAll<HTMLElement>('[data-slot="dialog-popup"]'),
        ].find((el) => !el.closest("[data-ui-states-sheet]"));
        if (!found) throw new Error("The dialog is not open");
        return found;
      });
      await copyPopup(popup, cell);
    },
  };
}

const states: ReadonlyArray<UiState> = [
  makeStepState("step-1-welcome", 0),
  makeStepState("step-2-tasks-bots-deploy", 1),
  makeStepState("step-3-before-you-start", 2),
];

it("cue-intro-splash", async () => {
  await page.viewport(1080, 2000);
  await captureUiStateSheet("cue-intro-splash", [{ title: "Cue onboarding", states }], {
    cellWidth: 740,
  });
});
