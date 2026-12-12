export type Tweet = {
  handle: string;
  content: string;
  excerpt?: string;
  link: string;
};

export const tweets = [
  {
    handle: "tannerlinsley",
    content:
      "Sheesh. @t3dotcodes is so good. This is the 3rd time trying it (and I do so holistically each time) and this time I'm staying for good.",
    excerpt: "Sheesh. @t3dotcodes is so good. ... this time I'm staying for good.",
    link: "https://x.com/tannerlinsley/status/2131876105217097745",
  },
  {
    handle: "shadcn",
    content: "My 2027 @t3dotcodes prediction: drop the Code. Just T3.",
    link: "https://x.com/shadcn/status/2118209162081640731",
  },
  {
    handle: "ryanflorence",
    content:
      "Got tired of bouncing between claude and codex and decided to give @t3dotcodes a shot, so far so good. I love being able to do art with astra and story with claude, etc.",
    excerpt: "I love being able to do art with astra and story with claude, etc.",
    link: "https://x.com/ryanflorence/status/2127263964145099204",
  },
  {
    handle: "tenobrus",
    content:
      "it has the best and smoothest setup for remote and multi-computer / tailscale linking ...",
    link: "https://x.com/tenobrus/status/2112215624852328782",
  },
  {
    handle: "AtharvaIngle7",
    content:
      "T3 Code is miles ahead of anything else i've tried (even the Codex app, which i haven't opened in a month fyi).",
    excerpt: "T3 Code is miles ahead of anything else i've tried",
    link: "https://x.com/AtharvaIngle7/status/2114267747203039682",
  },
  {
    handle: "tannerlinsley",
    content:
      "Switching models yet again! Which used to be a monthly existential crisis, but because of @t3dotcodes and @kodykoala now, so it's a fantastically boring workflow/infra operation. Model wars are the best.",
    excerpt:
      "Switching models yet again! ... it's a fantastically boring workflow/infra operation.",
    link: "https://x.com/tannerlinsley/status/2131481189408231718",
  },
  {
    handle: "shadcn",
    content:
      "A voice-to-text dictation app, with live transcription and edits, custom HUD, running on my own models (AI Gateway) is really just T3 code + one prompt. Insane.",
    excerpt: "A voice-to-text dictation app ... is really just T3 code + one prompt. Insane.",
    link: "https://x.com/shadcn/status/2114972098515096036",
  },
  {
    handle: "gabefletcher",
    content:
      "t3code is cracked.\n\ni asked it to launch every model & compare what they come up with, and it just did it. \n\n8 sub agents running the same brief at once, fable, opus, astra, sol and 4x gemini\n\nidk another tool where that's one sentence.\n\nt3 code is winning agentic engineering.",
    excerpt:
      "i asked it to launch every model & compare what they come up with, and it just did it.",
    link: "https://x.com/gabefletcher/status/2124393045407797252",
  },
  {
    handle: "serhiyhvala",
    content:
      "Now it’s the best app I’ve ever used. I can’t imagine my workday without it. I even cancelled my Cursor subscription. I just don’t need it anymore.",
    excerpt: "Now it’s the best app I’ve ever used. I can’t imagine my workday without it.",
    link: "https://x.com/serhiyhvala/status/2115375016061608018",
  },
  {
    handle: "thecsguy",
    content: "t3 code is the best designed coding ux i've used. ditched everything else",
    link: "https://x.com/thecsguy/status/2120042269722161598",
  },
  {
    handle: "calebfahlgren",
    content:
      "T3Code by @theo is by far the best harness out there right now!\n\n> immaculate mobile, remote control experience 📱\n> hot swap models, harnesses, etc ⇔\n> app config is json so agent can edit anything \n> really fast and performant 🏃‍➡️\n> open source!!\n> so easy to swap frontier <> open models\n\ngreat work @jullerino, @maria_rcks and team 👏",
    excerpt: "T3Code by @theo is by far the best harness out there right now!",
    link: "https://x.com/calebfahlgren/status/2114741441641513428",
  },
  {
    handle: "leodev",
    content:
      "it's kind of insane t3 code still hasn't been around for 1 year but it's grown so much",
    link: "https://x.com/leodev/status/2130347434014621741",
  },
] satisfies Tweet[];
