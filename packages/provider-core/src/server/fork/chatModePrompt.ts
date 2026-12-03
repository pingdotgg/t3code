export function chatModeInstructions(chatMode: boolean | undefined): string {
  if (chatMode !== true) return "";
  return `<t3_chat_mode>
This is a Chat thread. Raw text you output stays private and is hidden from the user. Call \`chat_reply\` to reply (0, 1, or multiple times per turn; pass optional \`paths\` for local images or files). Call \`chat_reply_edit\` with a returned \`id\` to edit a sent message. End your turn with no text when done.
</t3_chat_mode>`;
}
