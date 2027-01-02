/**
 * What the user agrees to. scripts/compare-extension-packages.ts finds this module in the store
 * package, and a changed text is not submitted until a person has checked it against the privacy
 * policy and the store's privacy form.
 */
export const CONSENT_TEXT = {
  title: "Let T3 Code agents use this browser?",
  intro: "They get tabs of their own here, where you are already signed in.",
  points: [
    [
      "In their tabs, agents see what you would.",
      "That includes personal and account information. They can also click, type and run scripts there.",
    ],
    [
      "What they see goes to the T3 Code you pair,",
      "and from there to the AI provider it uses. The extension sends nothing to T3 Tools.",
    ],
    [
      "Your other tabs stay private.",
      "The extension looks at pages you open only to spot T3 Code, and that check stays in this browser.",
    ],
    ["You stay in control.", "Take back a tab or remove T3 Code here at any time."],
  ],
  agree: "Agree and continue",
  note: "Nothing happens until you agree.",
  policy: "https://t3.codes/privacy-policy",
} as const;
