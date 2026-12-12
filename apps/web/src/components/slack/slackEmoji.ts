const SLACK_EMOJI: Readonly<Record<string, string>> = {
  "+1": "👍",
  thumbsup: "👍",
  "-1": "👎",
  thumbsdown: "👎",
  heart: "❤️",
  eyes: "👀",
  white_check_mark: "✅",
  heavy_check_mark: "✔️",
  tada: "🎉",
  pray: "🙏",
  fire: "🔥",
  "100": "💯",
  raised_hands: "🙌",
  joy: "😂",
  rolling_on_the_floor_laughing: "🤣",
  smile: "😄",
  grinning: "😀",
  slightly_smiling_face: "🙂",
  laughing: "😆",
  sweat_smile: "😅",
  wink: "😉",
  blush: "😊",
  heart_eyes: "😍",
  thinking_face: "🤔",
  upside_down_face: "🙃",
  cry: "😢",
  sob: "😭",
  see_no_evil: "🙈",
  clap: "👏",
  wave: "👋",
  ok_hand: "👌",
  muscle: "💪",
  point_up: "☝️",
  raised_hand: "✋",
  saluting_face: "🫡",
  rocket: "🚀",
  star: "⭐",
  sparkles: "✨",
  bulb: "💡",
  memo: "📝",
  x: "❌",
  warning: "⚠️",
  heavy_plus_sign: "➕",
  partying_face: "🥳",
  exploding_head: "🤯",
};

/** Slack sends a skin tone as a `::skin-tone-N` suffix on the shortcode. */
const SKIN_TONE_SUFFIX = /::skin-tone-\d+$/;

/** The emoji for a Slack reaction shortcode, or `:name:` when the shortcode is not a common one. */
export function slackEmojiText(name: string): string {
  const base = name.replace(SKIN_TONE_SUFFIX, "");
  return Object.hasOwn(SLACK_EMOJI, base) ? SLACK_EMOJI[base]! : `:${base}:`;
}
