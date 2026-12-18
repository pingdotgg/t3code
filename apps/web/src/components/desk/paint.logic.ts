import type { SlackFeedback } from "./slackFeedback";
import type { SlackUser } from "./slackTranscript";

export type DeskItem = {
  readonly id: string;
  readonly title: string;
  readonly reason: string;
  readonly suggested?: string;
  readonly hidden?: boolean;
  /** Slack thread a card opens. Absent on every other column. */
  readonly channel?: string;
  readonly threadTs?: string;
  readonly messageTs?: string;
  readonly senderId?: string;
  readonly sender?: SlackUser;
  readonly channelName?: string;
  readonly watch?: "support" | "context";
  readonly feedback?: SlackFeedback;
};

export type DeskResult = {
  readonly show: boolean;
  readonly threadId: string;
  readonly environmentId?: string;
  readonly items: readonly DeskItem[];
  readonly watchIncomplete?: boolean;
  readonly archived?: readonly DeskItem[];
};

export type DeskCard = Omit<DeskItem, "hidden"> & { readonly threadId: string };

export type DeskColumn =
  | { readonly state: "empty"; readonly threadId: string }
  | { readonly state: "cards"; readonly cards: readonly DeskCard[] };

export type DeskWatch = {
  readonly id: string;
  readonly title: string;
};

export const paintColumn = (result: DeskResult): DeskColumn => {
  const cards = result.show
    ? result.items
        .filter((item) => item.hidden !== true)
        .map(({ hidden: _hidden, ...item }) => ({ ...item, threadId: result.threadId }))
    : [];
  if (cards.length === 0) return { state: "empty", threadId: result.threadId };
  return { state: "cards", cards };
};

export const paintWatch = (watch: DeskWatch): DeskWatch => ({
  id: watch.id,
  title: watch.title,
});
