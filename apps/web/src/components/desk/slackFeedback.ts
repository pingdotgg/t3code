export type SlackFeedback = {
  status: "active" | "done" | "rejected";
  rating: "valuable" | "irrelevant" | null;
  note: string;
  version: number;
};
export type SlackAction = "valuable" | "reject" | "done" | "restore" | "clear" | "note" | "undo";
export type SlackFeedbackCommand = { action: SlackAction; version: number; note?: string };
export type SlackReviewExample = {
  channel: string;
  threadTs: string;
  reason: string;
  rating: "valuable" | "irrelevant";
  note: string;
};

export function isArchived(feedback?: SlackFeedback) {
  return feedback?.status === "done" || feedback?.status === "rejected";
}
