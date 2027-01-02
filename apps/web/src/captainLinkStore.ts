import type { CaptainLinkNeed } from "@t3tools/client-runtime/state/captain-moves";
import { create } from "zustand";

interface CaptainLinkRequest extends CaptainLinkNeed {
  readonly id: number;
  readonly answer: (linked: boolean) => void;
}

/** The link the user is asked for, one at a time. `CaptainLinkDialogHost` shows it. */
export const useCaptainLinkStore = create<{ readonly requests: ReadonlyArray<CaptainLinkRequest> }>(
  () => ({ requests: [] }),
);

let nextId = 0;

/** Asks for a link a captain needs. Resolves to whether to try its move again. */
export const offerCaptainLink = (need: CaptainLinkNeed): Promise<boolean> =>
  new Promise((resolve) => {
    const request: CaptainLinkRequest = {
      ...need,
      id: nextId++,
      answer: (linked) => {
        useCaptainLinkStore.setState(({ requests }) => ({
          requests: requests.filter((candidate) => candidate !== request),
        }));
        resolve(linked);
      },
    };
    useCaptainLinkStore.setState(({ requests }) => ({ requests: [...requests, request] }));
  });
