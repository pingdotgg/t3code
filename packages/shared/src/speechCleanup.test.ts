import { describe, expect, it } from "vite-plus/test";
import {
  cleanSpeechFragments,
  cleanSpeechTranscript,
  speechCleanupPrompt,
  speechCleanupStyle,
} from "./speechCleanup.ts";

describe("dictation cleanup", () => {
  it.each([
    ["Um, uh, uhm, erm, hmm, I I like C.", "I like C"],
    ["Uh, Can you, um, check the API, hmm.", "can you check the API"],
    ["Please please keep this very very fast!", "please please keep this very very fast!"],
    ["I, I really really like it.", "I really really like it"],
    ["We we need the the iOS SDK.", "we need the iOS SDK"],
    ["What about HTTP/2?", "what about HTTP/2?"],
    ["I’m using C++. Is that OK?", "I’m using C++. Is that OK?"],
    [
      "Check https://example.com/um?q=uh and foo_uh.ts.",
      "check https://example.com/um?q=uh and foo_uh.ts",
    ],
    ["Use `const um = 'uh'` in src/um.ts.", "use `const um = 'uh'` in src/um.ts"],
    ["URLParser reads um-hum and uh-oh.", "URLParser reads um-hum and uh-oh"],
    ["TypeScript, iOS, NASA and C#.", "TypeScript, iOS, NASA and C#"],
    ["Hmm, um, uh.", ""],
    ["Will fixed the bug.", "Will fixed the bug"],
    ["Well...", "Well..."],
    ["I-I like C and I really really do.", "I like C and I really really do"],
    ["Um, Run git add .", "run git add ."],
    ["Uh, Can can we use `i  um` here?", "can we use `i  um` here?"],
    ["Check i.js and the U.S.", "check i.js and the U.S."],
  ])("keeps the meaning of %s", (text, expected) => {
    expect(cleanSpeechTranscript(text, "casual", "en-US")).toBe(expected);
  });

  it("respects the language, paragraph breaks, correction cue and verbatim mode", () => {
    const text = "  Um, I I like C.  ";
    expect(cleanSpeechTranscript(text, "off")).toBe(text);
    expect(cleanSpeechTranscript("uh, please check this", "clean", "en")).toBe(
      "Please check this.",
    );
    expect(cleanSpeechTranscript("um can you check this", "clean", "en")).toBe(
      "Can you check this?",
    );
    expect(cleanSpeechTranscript("What I want is a dark theme", "clean", "en")).toBe(
      "What I want is a dark theme.",
    );
    expect(cleanSpeechTranscript("what happened to the button", "clean", "en")).toBe(
      "What happened to the button?",
    );
    expect(cleanSpeechTranscript("who broke the build", "clean", "en")).toBe(
      "Who broke the build?",
    );
    expect(cleanSpeechTranscript("What is this", "clean", "en")).toBe("What is this?");
    expect(cleanSpeechTranscript('Print "hello um world".', "clean", "en")).toBe(
      'Print "hello um world".',
    );
    expect(cleanSpeechTranscript("Print 'hello um world'.", "clean", "en")).toBe(
      "Print 'hello um world'.",
    );
    expect(cleanSpeechTranscript("I don't um can't do that", "clean", "en")).toBe(
      "I don't can't do that.",
    );
    expect(cleanSpeechFragments(['Um, show "hello', 'um world".'], "clean", "en")).toEqual([
      'Show "hello',
      'um world".',
    ]);
    expect(cleanSpeechFragments(['Print "hello', "um", 'world".'], "clean", "en")).toEqual([
      'Print "hello',
      "um",
      'world".',
    ]);
    expect(cleanSpeechFragments(["Use `const", "um = 1`"], "clean", "en")).toEqual([
      "Use `const",
      "um = 1`",
    ]);
    expect(cleanSpeechTranscript("Where should we move this", "clean", "en")).toBe(
      "Where should we move this?",
    );
    expect(cleanSpeechTranscript("Check whether the can can be recycled.", "clean", "en")).toBe(
      "Check whether the can can be recycled.",
    );
    expect(cleanSpeechTranscript("Hmm, i like C.", "clean", "en")).toBe("I like C.");
    expect(cleanSpeechTranscript("Um, one.\n\nUh, two.", "clean", "en")).toBe("one.\n\ntwo.");
    expect(cleanSpeechTranscript("Ähm, um drei Uhr.", "clean", "de-DE")).toBe("um drei Uhr.");
    expect(cleanSpeechTranscript("Make it red, um, blue.", "clean", "en", "um")).toBe(
      "Make it red, um, blue.",
    );
  });

  it.each(["auto", undefined, "und", "de-DE", "pt-BR"])(
    "preserves non-English words with locale %s",
    (locale) => {
      for (const text of ["Wir treffen uns um drei Uhr.", "Quero um café."]) {
        expect(cleanSpeechTranscript(text, "casual", locale)).toBe(text);
        expect(cleanSpeechTranscript(text, "clean", locale)).toBe(text);
      }
    },
  );

  it("keeps legacy opt-outs and gives explicit instructions priority over the preset", () => {
    expect(speechCleanupStyle({ speechRemoveFillerWords: false })).toBe("off");
    expect(speechCleanupStyle({})).toBe("clean");
    expect(
      speechCleanupStyle({ speechCleanupStyle: "casual", speechRemoveFillerWords: false }),
    ).toBe("casual");
    expect(speechCleanupStyle({ speechCleanupStyle: "off", speechRemoveFillerWords: true })).toBe(
      "off",
    );
    const custom = { mode: "custom", customInstructions: "Spell out dates." } as const;
    expect(speechCleanupPrompt("casual", custom)).toEqual(custom);
    expect(
      speechCleanupPrompt("casual", { mode: "custom", customInstructions: " " }).customInstructions,
    ).toContain("lowercase");
    expect(speechCleanupPrompt("clean").mode).toBe("default");
  });
});
