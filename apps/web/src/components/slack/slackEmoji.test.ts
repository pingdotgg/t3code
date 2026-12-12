import { expect, it } from "vite-plus/test";

import { slackEmojiText } from "./slackEmoji";

it.each([
  ["thumbsup", "👍"],
  ["+1", "👍"],
  ["heart", "❤️"],
  ["eyes", "👀"],
  ["white_check_mark", "✅"],
  ["tada", "🎉"],
  ["pray", "🙏"],
  ["fire", "🔥"],
  ["100", "💯"],
  ["raised_hands", "🙌"],
  ["joy", "😂"],
])("maps the common shortcode %s to %s", (name, emoji) => {
  expect(slackEmojiText(name)).toBe(emoji);
});

it.each([
  ["thumbsup::skin-tone-2", "👍"],
  ["raised_hands::skin-tone-6", "🙌"],
  ["pray::skin-tone-3", "🙏"],
])("drops the skin tone from %s", (name, emoji) => {
  expect(slackEmojiText(name)).toBe(emoji);
});

it.each([
  ["partyparrot", ":partyparrot:"],
  ["custom-team-logo::skin-tone-4", ":custom-team-logo:"],
  ["constructor", ":constructor:"],
  ["toString", ":toString:"],
  ["", "::"],
])("shows the unknown shortcode %s as %s", (name, text) => {
  expect(slackEmojiText(name)).toBe(text);
});
