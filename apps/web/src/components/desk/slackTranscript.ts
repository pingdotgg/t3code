export type SlackUser = { name: string; avatar?: string };
export type SlackReaction = { name: string; count: number; mine: boolean };
export type SlackEntry = {
  ts: string;
  user: string;
  text: string;
  files?: string[];
  reactions: SlackReaction[];
};
export type SlackTranscript = {
  channelName: string;
  messages: SlackEntry[];
  hasOlder: boolean;
  users: Record<string, SlackUser>;
};
