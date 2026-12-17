/**
 * Chat column layout while the Bot mission sidebar can sit beside the conversation.
 * The two-column grid track only exists at desktop widths; on narrow viewports the column is a
 * flex stack and the sidebar is an absolute full-height overlay, so `col-start-2` from an
 * empty `auto` track can never become its 0px containing block.
 */
export const BOT_MISSION_CHAT_COLUMN_CLASS =
  "relative flex min-h-0 min-w-0 flex-col overflow-x-hidden md:grid md:grid-cols-[minmax(0,1fr)_auto] md:grid-rows-[auto_minmax(0,1fr)]";

/** The desktop sidebar track shrinks to the chat column's right edge below 768px. */
export const BOT_MISSION_SIDEBAR_CLASS =
  "flex min-h-0 w-[27rem] shrink-0 flex-col overflow-hidden border-l border-border bg-card/40 dark:bg-card/20 md:col-start-2 md:row-start-2 max-md:absolute max-md:inset-y-0 max-md:right-0 max-md:z-30 max-md:w-full max-md:max-w-[27rem] max-md:bg-background max-md:shadow-lg";
