export type ViewedPress = { key: string; viewed: boolean; landed?: unknown };
export const pressedViewed = (key: string, read: unknown, press?: ViewedPress) =>
  press?.key === key && [undefined, read].includes(press.landed) ? press.viewed : undefined;
