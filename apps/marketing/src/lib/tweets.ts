export type Tweet = {
  handle: string;
  content: string;
  excerpt?: string;
  link: string;
};

/** Who the quoted people are, from their own bios and sites. Someone without an entry shows as their handle. */
export const people: Record<string, { name: string; role: string }> = {
  mvanhorn: { name: "Matt Van Horn", role: "Co-founder of Lyft and June" },
  greenzeta: { name: "Matthew Wilber", role: "Software engineer, S&P Global" },
  kneath: { name: "Kyle Aster", role: "Helped design GitHub pull requests" },
  VicVijayakumar: { name: "Vic Vijayakumar", role: "Principal engineer" },
  ryanflorence: { name: "Ryan Florence", role: "Co-creator of React Router and Remix" },
  QuinnyPig: { name: "Corey Quinn", role: "Chief Cloud Economist, Duckbill" },
  DavidKPiano: { name: "David Khourshid", role: "Creator of XState" },
  enesakar: { name: "Enes Akar", role: "Co-founder of Upstash" },
  shadcn: { name: "shadcn", role: "Creator of shadcn/ui" },
  MatthewBerman: { name: "Matthew Berman", role: "AI YouTuber, founder of Forward Future" },
  NicolasZu: { name: "Nicolas Zullo", role: "Makes games with AI" },
  dhh: { name: "DHH", role: "Creator of Ruby on Rails" },
  tannerlinsley: { name: "Tanner Linsley", role: "Creator of TanStack" },
  ChristianSelig: { name: "Christian Selig", role: "Creator of Apollo for Reddit" },
  _winter_wonders: { name: "winter", role: "Security researcher" },
  MichaelArnaldi: { name: "Michael Arnaldi", role: "BDFL of Effect" },
  milos_gis: { name: "That map guy", role: "Teaches geospatial skills" },
  jarrodwatts: { name: "Jarrod Watts", role: "Lead AI Engineer, Monad" },
  EvanOtero: { name: "Evan Otero", role: "Google DeepMind" },
  nutlope: { name: "Hassan", role: "Director of DevEx, Together AI" },
  bigboxSWE: { name: "bigboxSWE", role: "Dev YouTuber" },
  daniel_mac8: { name: "Dan McAteer", role: "Columnist, Latent Space" },
};

export const tweets = [
  {
    handle: "bigboxSWE",
    content:
      "Congratulations to @theo and the amazing team at @t3dotcodes - I genuinely don't know how I got any work done before T3 code. So well deserved!",
    excerpt: "...I genuinely don't know how I got any work done before T3 code.",
    link: "https://x.com/bigboxSWE/status/2135217191490662817",
  },
  {
    handle: "EvanOtero",
    content: "@theo We can’t say this enough. Pls use antigravity and neon in T3 Code it’s great:)",
    excerpt: "...Pls use antigravity and neon in T3 Code it’s great:)",
    link: "https://x.com/EvanOtero/status/2129135628130631683",
  },
  {
    handle: "MatthewBerman",
    content: "UI/UX rankings:\n\nT3 …………… > Codex > AGY > Claude",
    excerpt: "UI/UX rankings:\nT3\u00a0……………\u00a0>\u00a0Codex >\u00a0AGY >\u00a0Claude",
    link: "https://x.com/MatthewBerman/status/2133817355407138832",
  },
  {
    handle: "enesakar",
    content:
      "I used Claude Code Desktop and Codex before.\n\nI can easily say @t3dotcodes is much better than both.\n\nIt gives hope to startups and entrepreneurs to see a bunch of open source devs build a better product than trillion-dollar giants.",
    excerpt: "...a bunch of open source devs build a better product than trillion-dollar giants.",
    link: "https://x.com/enesakar/status/2133079607293477329",
  },
  {
    handle: "daniel_mac8",
    content:
      "I installed @t3dotcodes on Friday and it’s actually great?\n\nWTF?\n\nI’m sorry @theo, I was not familiar with your game.",
    excerpt:
      "I installed @t3dotcodes on Friday and it’s actually great? WTF? I’m sorry @theo, I was not familiar with your game.",
    link: "https://x.com/daniel_mac8/status/2124500273506705442",
  },
  {
    handle: "kneath",
    content:
      "If you’re still stuck on TUIs and Slack, I highly recommend trying an actual ADE hosted on an always-on machine.\n\nThen you could be like me, fixing bugs in my iPad app, on my iPad. With the embedded iPad simulator. And shipping a build back over Wi-Fi. All without leaving the hot tub.\n\n@t3dotcodes + Tailscale + Basement Mac is a really, really great experience right now.",
    excerpt: "...fixing bugs in my iPad app, on my iPad... All without leaving the hot tub.",
    link: "https://x.com/kneath/status/2130732816958943554",
  },
  {
    handle: "VicVijayakumar",
    content:
      "I was raving about @t3dotcodes at work and this guy said “but I really dislike Theo” - which is fair - and I had to be like okay you should download the project off of github and change it and I bet Theo just hates that",
    link: "https://x.com/VicVijayakumar/status/2124623470755549661",
  },
  {
    handle: "milos_gis",
    content:
      "Installed T3 Code today and was blown away by its core functionalities: one of them being support for major providers (Anthropic/Cursor/OpenAI) and automatic connection to all of my accounts, including Git and GitHub!\n\nOn top of that, T3 Code consumes several times less RAM than either Claude ot Codex desktop apps. I found my new IDE and I'm not going back to memory eaters. Thank you for developing and open-sourcing this power machine",
    excerpt: "...I found my new IDE and I'm not going back to memory eaters.",
    link: "https://x.com/milos_gis/status/2085668795109056980",
  },
  {
    handle: "nutlope",
    content:
      "This didn't make it into the video since I recorded this a few weeks ago, but I've been using T3 Code quite a lot as my main orchestrator the last couple weeks.\n\nWould highly recommend trying it, @theo & team killed it!",
    excerpt:
      "...I've been using T3 Code quite a lot as my main orchestrator... @theo & team killed it!",
    link: "https://x.com/nutlope/status/2132527865740873807",
  },
  {
    handle: "NicolasZu",
    content:
      "Here is the current best setup to enjoy agentic AI\n- T3 Code to use all your subs in one place: Anthropic, OpenAI and Gemini\n- One always-on machine (Mac Mini for Computer Use, otherwise any Linux)\n- iPhone Duo with the T3 Code app and remote control of your machine \n- TailScale on all your machines \n- A VPS to deploy your apps \n\nAfter that life is just good \n\nE.g I am on the country side, near a fireplace, and through my Duo I have Neon working on my Mac Mini, currently running perf profiling of my game on my SteamDeck",
    excerpt: "T3 Code to use all your subs in one place: Anthropic, OpenAI and Gemini",
    link: "https://x.com/NicolasZu/status/2124433220007579860",
  },
  {
    handle: "upstash",
    content:
      "More and more people on our team are trying T3 Code\n\nOne of my favorite features is remote environments. I can chat from my laptop/phone and have agents work on my Mac or in remote sandboxes\n\nQuick demo 👇",
    excerpt: "More and more people on our team are trying T3 Code",
    link: "https://x.com/upstash/status/2133227487479918764",
  },
  {
    handle: "greenzeta",
    content:
      "The T3 Code mobile app by @t3dotcodes is amazing. I pushed three commits along while mowing the lawn. Incredible. @theo @jullerino",
    excerpt: "...I pushed three commits along while mowing the lawn. Incredible.",
    link: "https://x.com/greenzeta/status/2114006506140020864",
  },
  {
    handle: "jarrodwatts",
    content:
      "I spent months of my life and thousands of dollars looking for the best AI coding setup.\n\nI've finally found it - T3 Code.\n\nSo, I made a video showing my full $1,000/mo setup:",
    excerpt:
      "I spent months of my life and thousands of dollars looking for the best AI coding setup. I've finally found it - T3 Code.",
    link: "https://x.com/jarrodwatts/status/2119275098997657658",
  },
  {
    handle: "ChristianSelig",
    content:
      "Been using T3 Code more and really liking it, being able to switch between which agent you want to use without learning and configuring a new app is really handy, not to mention the orchestration tools and creature comforts. Would recommend 👍",
    excerpt: "Been using T3 Code more and really liking it... Would recommend 👍",
    link: "https://x.com/ChristianSelig/status/2129979997905395751",
  },
  {
    handle: "ryanflorence",
    content:
      "Got tired of bouncing between claude and codex and decided to give @t3dotcodes a shot, so far so good. I love being able to do art with astra and story with claude, etc.",
    excerpt:
      "Got tired of bouncing between claude and codex and decided to give @t3dotcodes a shot, so far so good.",
    link: "https://x.com/ryanflorence/status/2127263964145099204",
  },
  {
    handle: "ryanflorence",
    content:
      "And my coding harness, R3, is complete, and it's glorious. Thanks for open sourcing it @theo",
    link: "https://x.com/ryanflorence/status/2129248790091870421",
  },
  {
    handle: "mvanhorn",
    content:
      "Okay I've officially switched from CMUX -> T3 Code by @theo.  The mobile app is what pushed me over the edge.  I've never been this productive on mobile before.   Also shout out to @jullerino who's crushing PRs as they come in (including mine - thank you!)",
    excerpt:
      "The mobile app is what pushed me over the edge. I've never been this productive on mobile before.",
    link: "https://x.com/mvanhorn/status/2122862147554447803",
  },
  {
    handle: "viticci",
    content:
      "The built-in iOS simulator in @t3dotcodes is maybe the best one I've ever tested...?\n\nShows up with an icon at the bottom, you can open it, preview in real-time *and* interact with it.\n\nThis is sweet. And it's running off my remote Mac.",
    excerpt: "The built-in iOS simulator in @t3dotcodes is maybe the best one I've ever tested...?",
    link: "https://x.com/viticci/status/2104149267304894541",
  },
  {
    handle: "elie2222",
    content:
      "T3Code is excellent.\n\nI've been a big Conductor user for the last year. T3Code builds on its ideas well and does a few things better.\n\nWhat I like about it:\n\n1. It lets me use ChatGPT/Claude in one app. Every agentic coding app supports this, but this is the main reason you'd use some other app over the official Claude/ChatGPT apps, so I list this first.\n\n2. Great cross-device support. It lets me start a session on my Mac Mini via my laptop or my phone. Or a cloud server. Really nice for on the go or helping me offload tasks to another device. Especially helpful when running many parallel sessions running the app and simulators.\n\n3. Snooze - this might be my favourite feature. I love to have an empty sidebar. Inbox zero (go figure 😂). But many tasks might need a follow-up a few hours/days later. Snooze moves the task out of the main sidebar, out of the way.\n\n4. Auto Settled - T3Code has 4 main categories:\n1. Needs you\n2. Working\n3. Snoozed\n4. Settled\nAnd then also Archived (and Deleted)\n\n\"Needs you\" is the only panel that shows for me most of the time. If I need to handle a task later I snooze it.\nSettled is an interesting one. And confused me initially. I thought it was Archived, but it's different.\nArchived doesn't show in the sidebar whereas Settled does (although I have it collapsed most of the time).\n\nThe big thing about Settled is that chats will Auto Settle. When a task is done it will automatically move into Settled. e.g. if the PR you were working on was merged.\n\nThere are problems with this. Because chats get Settled before they're actually completed. Just because a PR was merged doesn't mean I don't have more work to do on that thread.\n\nIt seems like Jev or Luna/Haiku looking at the last message could handle this better and wouldn't make the same mistakes it's making today. I'm sure this will get improved.\n\nIn any case, because Settled isn't certain, I have to go through the Settled chats and archive each myself (and unsettle the ones that aren't done).\n\nT3Code is missing shortcuts for Archive which I think is a mistake and I've opened an issue to get that added. @theo, hopefully the above makes it clear why this is important!\n\n5. You can control the product via CLI or chat. For example, you can tell an agent to archive all chats that are Settled and actually completed. I also hooked up another internal tool I built to T3Code and it automatically starts chats for me when I need them.\n\n6. Worktree support - this is the core of Conductor too. Conductor does this the best of any app I've seen but T3Code handles this well too and I have my T3Code set up to create worktrees by default. It's easy to toggle it on/off so you're not forced to use either.\n\n7. Built-in browser - works well. Basically every other app has this too these days.\n\n8. Sidebar design - stuff gets hidden away well. Active chats bounce up to the top. The rest stay at the bottom. This is just very nice UX.\n\n9. Cite - you can highlight text and directly reply to it. Many products have this, but Conductor is missing it :(\n\n10. And the rest: free, open source, bring your own subscriptions, hackable, fast. \n\nWorth giving a go. I tried it a few months ago, and it never stuck, but it's come a long way since.\n\nAlso excited to add T3C support for @rakazobot tomorrow!\n\nI'll be releasing a video on T3Code soon. Follow me to get notified when that goes live.",
    excerpt: "T3Code is excellent... T3Code builds on its ideas well and does a few things better.",
    link: "https://x.com/elie2222/status/2117013138071847071",
  },
  {
    handle: "djsmith42",
    content:
      "I've been using T3 Code for the past 3 weeks, and it's incredible.\n\nT3 Code makes coding fun again. It really does remove some of the pain that AI has brought to software engineering.",
    excerpt: "T3 Code makes coding fun again.",
    link: "https://x.com/djsmith42/status/2118410939146141856",
  },
  {
    handle: "aniketapanjwani",
    content:
      "Last week, I decided for the 3rd time to try @theo's T3 Code. The first two attempts (~6 and 3 months ago) I still stuck with the ChatGPT app, but now I've switched over all my work to T3 Code.\n\nWhy switch at all? I felt on the ChatGPT app I was using OpenAI models inefficiently too often in my workflow. Opus 5.5 high is my preferred default model for the last 1-2 months, but I would only use it mostly only by having Astra call it via a skill.\n\nT3 Code is actually - for the most part - a nicer interface than either the ChatGPT desktop app or the Claude desktop app. \n\n> Instead of \"archiving\" chats, they get \"settled\", and they're still visible at the bottom of the sidebar.\n> It's actually easier to connect the mobile app to the desktop app than it was for either ChatGPT or Claude desktop app.\n> Easily accessible and well-designed token usage/limits UI across all providers.\n> Nicer UI/UX for adding new folders/projects\n> More annotation tools (e.g. draw/region)\n> You can use Computer Use via OpenAI models/ChatGPT subscription!\n\nThere are some small papercuts I hope they fix soon:\n\n- Can't annotate by selecting text as you can in ChatGPT Desktop app. I like the annotate/quick annotate distinction OpenAI has made, T3 doesn't have this.\n- The ChatGPT Desktop app appears to treat annotation as a distinct \"mode\", as in vim. So, you can see all the accumulated annotations on the document you're annotating. This is very useful. T3 doesn't do this.\n- Can't take photos with Camera in the mobile app (but you can attach photos taken by Camera outside the mobile app, so not a huge deal)\n\nThe most important thing for me is the ability to flexibly move between models with no friction. Using T3 Code now makes me *more* inclined to pick up a Gemini and Grok subscription, because it's no additional mental cost now to manage those chats.\n\nI was thinking of doing more exhaustive evaluations of different ADEs, but I'm quite satisfied now with T3 Code and will stick with it.",
    excerpt:
      "...I still stuck with the ChatGPT app, but now I've switched over all my work to T3 Code.",
    link: "https://x.com/aniketapanjwani/status/2121982721475899431",
  },
  {
    handle: "ryanrhughes",
    content:
      "Then there's the mobile app. All of my threads, on all of my environments, in my pocket. Fantastic.\n\nWhile traveling the other day, I had to use T3 Code alongside my old Claude Code + Herdr setup from 36,000ft on my phone.\n\nOn T3 Code, it felt like LAN. On the TUI, every keystroke took about 1sec to show up because it had to roundtrip to the device before I was able to actually see it. Brutal.",
    excerpt: "All of my threads, on all of my environments, in my pocket. Fantastic.",
    link: "https://x.com/ryanrhughes/status/2093051708939059204",
  },
  {
    handle: "QuinnyPig",
    content:
      "Of course @theo is gonna favor his own product.\n\nBut I don’t have a horse in this race, so believe me when I say T2 code is freaking transformational.",
    excerpt:
      "...I don’t have a horse in this race, so believe me when I say T2 code is freaking transformational.",
    link: "https://x.com/QuinnyPig/status/2089581739887014376",
  },
  {
    handle: "dhh",
    content:
      "Omarchy is going to ship with an installer for T2 Code because it's a cool project that a lot of people enjoy. Squashing beefs in the process is just bonus.",
    excerpt:
      "Omarchy is going to ship with an installer for T2 Code because it's a cool project...",
    link: "https://x.com/dhh/status/2090332565966123041",
  },
  {
    handle: "shadcn",
    content:
      "A voice-to-text dictation app, with live transcription and edits, custom HUD, running on my own models (AI Gateway) is really just T3 code + one prompt. Insane.",
    excerpt: "A voice-to-text dictation app... is really just T3 code + one prompt. Insane.",
    link: "https://x.com/shadcn/status/2114972098515096036",
  },
  {
    handle: "tannerlinsley",
    content:
      "Sheesh. @t3dotcodes is so good. This is the 3rd time trying it (and I do so holistically each time) and this time I'm staying for good.",
    excerpt: "Sheesh. @t3dotcodes is so good... this time I'm staying for good.",
    link: "https://x.com/tannerlinsley/status/2131876105217097745",
  },
  {
    handle: "MichaelArnaldi",
    content:
      "Since I've started using T2 Code I no longer care which harness is used, I'd actually love to get rid of all of them and just use @tim_smart 's clanka",
    excerpt: "Since I've started using T2 Code I no longer care which harness is used",
    link: "https://x.com/MichaelArnaldi/status/2110290227021365720",
  },
  {
    handle: "calebfahlgren",
    content:
      "T3Code by @theo is by far the best harness out there right now!\n\n> immaculate mobile, remote control experience 📱\n> hot swap models, harnesses, etc ⇔\n> app config is json so agent can edit anything \n> really fast and performant 🏃‍➡️\n> open source!!\n> so easy to swap frontier <> open models\n\ngreat work @jullerino, @maria_rcks and team 👏",
    excerpt: "T3Code by @theo is by far the best harness out there right now!",
    link: "https://x.com/calebfahlgren/status/2114741441641513428",
  },
  {
    handle: "DavidKPiano",
    content: "It's like Claude Code if they didn't vibe-code the entire thing",
    link: "https://x.com/DavidKPiano/status/2054682983504719930",
  },
  {
    handle: "tannerlinsley",
    content: "I would just use T2 Code at that point and contribute back.",
    link: "https://x.com/tannerlinsley/status/2035067912659341399",
  },
  {
    handle: "RhysSullivan",
    content:
      "T2 Code is worth giving a try if you haven’t yet\n\nIt takes what I liked so much about codex’s remote setup and improves upon it, it’s a great UX using it on both desktop and mobile\n\nAlso is just nice to have all the official harnesses in one app",
    excerpt: "It takes what I liked so much about codex’s remote setup and improves upon it",
    link: "https://x.com/RhysSullivan/status/2089750636686643493",
  },
  {
    handle: "thecsguy",
    content:
      "switched to omarchy + t3 code on my 5 year old thinkpad x1\n\nit runs faster, feels smoother and gets better battery life than any laptop i've ever owned 🤣\n\nt3 code is the best designed coding ux i've used. ditched everything else\n\nwhole workflow now: t3 code, grok bot, omarchy",
    excerpt: "...t3 code is the best designed coding ux i've used. ditched everything else",
    link: "https://x.com/thecsguy/status/2120042269722161598",
  },
  {
    handle: "Rasmic",
    content:
      "I can't believe my favourite gui is built by a YouTuber and a Swedish guy named Julius",
    link: "https://x.com/Rasmic/status/2113063390515995066",
  },
  {
    handle: "AtharvaIngle7",
    content:
      "T2 Code is miles ahead of anything else i've tried (even the Codex app, which i haven't opened in a month fyi).",
    excerpt: "T2 Code is miles ahead of anything else i've tried",
    link: "https://x.com/AtharvaIngle7/status/2114267747203039682",
  },
  {
    handle: "gabefletcher",
    content:
      "t3code is cracked.\n\ni asked it to launch every model & compare what they come up with, and it just did it. \n\n8 sub agents running the same brief at once, fable, opus, astra, sol and 4x gemini\n\nidk another tool where that's one sentence.\n\nt3 code is winning agentic engineering.",
    excerpt: "t3code is cracked... 8 sub agents running the same brief at once...",
    link: "https://x.com/gabefletcher/status/2124393045407797252",
  },
  {
    handle: "appfactory",
    content:
      "This is a popular opinion now, but T2 Code is a pleasure to use.\n\nIt is the most sane version of an agent orchestrator that I've used: It has well thought out defaults and good performance.\n\nWell done T2 Team!",
    excerpt: "It is the most sane version of an agent orchestrator that I've used",
    link: "https://x.com/appfactory/status/2108498055074812393",
  },
  {
    handle: "tenobrus",
    content:
      "i downloaded t3code and bought a second claude max subscription . here's my impressions \n\n- it has the best and smoothest setup for remote and multi-computer / tailscale linking and threads i've ever seen. significantly better than any first party app. even with codex selecting a remote is fiddly and confusing as fuck and it's usually insanely laggy and at some point you run into a weird nightmare where you need to have a specifically named github repo for a project to span multiple machines??? it's all just shockingly bad. t3code was clearly built by ppl who just actually have like four computers sitting around they want to use simultaneously, exactly as i do and seemingly unlike any lab employees. it Just Works, and it also (shockingly!!) just works incredibly smoothly on mobile as well!! assuming of course you have tailscale\n- similar situation for cross agent communication. i've fucked around with this and been running my own hacked together system for codex and claude code to use each others native messaging tools to communicate, and it's always a little janky. t3 basically just gets this right, every provider has all their usual tools and isn't forced into some weird fucked up stripped down harness, but they also understand that they're running in t3 and have quite reliable and well designed ways to start threads of any available model type and communicate and query between them. it's smooth as shit\n- however all of this beautiful smoothness immediately gets fucking blown to bits when you realize that while you can connect ur machines and start and read and write cross provider threads from anywhere no problem.... threads on different machines can't contact each other at all. literally zero route. i was so dumbfounded by this i didn't believe it for about 30 minutes and just tried to get claude to tell me what part of setup id missed or what setting i hadn't toggled. but no, there really is no support. it appears to be actively in the works! they have a PR chain up on github. but this really took me out of my warm initial glow lol. luckily, it is open source, so i ended up solving this just by letting claude finish this feature locally , and it didn't take too long. \n- the ui and ux is snappy as fuck. it clearly does not appear vibecoded, care has obviously gone into this experience. there are opinionated design choices and features.\n- unfortunately, i kinda hate the opinions. i respect where they're coming from but the overall look and feel of the app is not for me, the sidebar especially is a fucking painful cacophony with no good way to organize that i could find, and the whole \"settling\" concept is something for people who use agents in a very different way than me\n- the multi sub support is fucking amazing tho. i basically would not have considered bothering if i had to wrangle it just via claude code, but with t3 again it was extremely intuitive to set up and use afterwards \n- after using it for about half a day i realized i was basically losing my mind looking at it, and had been losing my mind looking at claude code prior . so i finally gave in , decided opus 5.5 was good enough for this not to be completely retarded, and just started building my own agent harness using t3 as the backend. i have of course done this before and given up due to it being a massive nerd snipe waste of time. but t3 is a good enough base and coding models are fast enough at this now i think we might be juuuuuuust over the threshold \n\nanyway props to theo and team, they clearly care and have figured a bunch of annoying shit out, even if at the end of the day their precise choices aren't for me",
    excerpt:
      "...it has the best and smoothest setup for remote and multi-computer / tailscale linking...",
    link: "https://x.com/tenobrus/status/2112215624852328782",
  },
  {
    handle: "linuz90",
    content:
      "I’m at the gym and my own personal gym app misses some exercises.\n\nSo I launch a T2 Code thread and ship updates as I train.\n\nGolden age for makers or peak AI psychosis?",
    excerpt:
      "...gym app misses some exercises. So I launch a T2 Code thread and ship updates as I train.",
    link: "https://x.com/linuz90/status/2110051011578745210",
  },
  {
    handle: "d3layd",
    content:
      "Everyone needs to stop working on ADEs @theo and the gang already killed it with @t3dotcodes",
    link: "https://x.com/d3layd/status/2131854199457739148",
  },
  {
    handle: "tannerlinsley",
    content: "I would just use T3 Code at that point and contribute back.",
    link: "https://x.com/tannerlinsley/status/2035067912659341399",
  },
  {
    handle: "ex0t1clol",
    content: "T2 Code is proof electron apps don't have to suck",
    link: "https://x.com/ex0t1clol/status/2054666870008021197",
  },
  {
    handle: "mweinbach",
    content: "T2 Code with connect in just a web browser is so killer I love it so much",
    link: "https://x.com/mweinbach/status/2077595624707395636",
  },
  {
    handle: "ryanrhughes",
    content:
      "I think I've finally found the one AI harness to steal me away from the terminal — @t2dotcodes.",
    excerpt: "I think I've finally found the one AI harness to steal me away from the terminal",
    link: "https://x.com/ryanrhughes/status/2093051703616573769",
  },
  {
    handle: "developedbyed",
    content: "might say alpha but T2 code is pretty awesome, really fast too",
    link: "https://x.com/developedbyed/status/2030627970532921605",
  },
  {
    handle: "PavolRusnak",
    content:
      "Super pleasantly surprised with @t2dotcodes\n\nSpent countless hours trying to get OpenClaw or Hermes Agent working for my use cases to no avail\n\nBut with t2 everything just works as expected and on my first try!",
    excerpt: "...with t2 everything just works as expected and on my first try!",
    link: "https://x.com/PavolRusnak/status/2114844388136267873",
  },
  {
    handle: "amritwt",
    content:
      "I finally installed T2 Code and I am in awe about how it connects to a remote VM seamlessly with no Tailscale",
    excerpt: "...I am in awe about how it connects to a remote VM seamlessly with no Tailscale",
    link: "https://x.com/amritwt/status/2104046763418263999",
  },
  {
    handle: "_winter_wonders",
    content: "Heartbreaking: AI-hater has to admit T2 Code is really good.",
    link: "https://x.com/_winter_wonders/status/2052350198764970434",
  },
  {
    handle: "szdziedzic",
    content:
      "I became a T2 Code user recently - it’s great especially if you have many subs and many machines to manage. I recommend giving it a shot if you haven’t already 👏.",
    excerpt: "...it’s great especially if you have many subs and many machines to manage.",
    link: "https://x.com/szdziedzic/status/2103225721007005823",
  },
  {
    handle: "JoshuaRileyDev",
    content:
      "Well I was 2,000 miles away on holiday and able to do iOS development from just my phone, T2 Code’s remote feature is a magical experience",
    excerpt: "I was 2,000 miles away on holiday and able to do iOS development from just my phone",
    link: "https://x.com/JoshuaRileyDev/status/2094379365408616837",
  },
  {
    handle: "aronprins",
    content:
      "T2 Code works better than Claude and Codex combined… and T2 actually combines then (and more!) 🤯\n\nHuge shoutout to @theo and @jullerino\n\nAmazing product fellers 🔥🙌",
    excerpt:
      "T2 Code works better than Claude and Codex combined… and T2 actually combines then (and more!)",
    link: "https://x.com/aronprins/status/2089761738358915267",
  },
  {
    handle: "teja2495",
    content:
      "I’ve completely switched to T2 Code for all my workflows. I just switch between different subscriptions and harnesses depending on what I need.",
    excerpt: "I’ve completely switched to T2 Code for all my workflows.",
    link: "https://x.com/teja2495/status/2052420254991581623",
  },
  {
    handle: "enunomaduro",
    content: "So I tried @theo's T2 Code...",
    link: "https://x.com/enunomaduro/status/2091915930141876495",
  },
  {
    handle: "pocarles",
    content:
      "Only using Codex and T2 now.\n\nI thought all AI coding harnesses had roughly the same impact. Using T2 Code taught me how wrong I was. The interface between you and the model changes everything.",
    excerpt:
      "Using T2 Code taught me how wrong I was. The interface between you and the model changes everything.",
    link: "https://x.com/pocarles/status/2054673964274758046",
  },
  {
    handle: "BennettBuhner",
    content:
      "T2 Code is literally Codex but better; all your favorite models and harnesses, accessible anywhere! The app is great but the website is even greater, so instead of needing to SSH into a machine, T2 IS my SSH!",
    excerpt:
      "T2 Code is literally Codex but better; all your favorite models and harnesses, accessible anywhere.",
    link: "https://x.com/BennettBuhner/status/2054667115697754387",
  },
  {
    handle: "leodev",
    content:
      "T2 Code is probably the first coding gui that didn't suck performance wise and had a smart team behind it.",
    link: "https://x.com/leodev/status/2054679746353537042",
  },
  {
    handle: "Shay_Benshabtay",
    content:
      "T2 code is not perfect, but it's damn good. Open and fun , I can make my own fork for my uses and use the great tooling with my own needs.",
    link: "https://x.com/Shay_Benshabtay/status/2054668503857156326",
  },
  {
    handle: "iamkaffe",
    content: "T2 Code was the first one to truly care about Linux users.",
    link: "https://x.com/iamkaffe/status/2054675539311411280",
  },
  {
    handle: "kostyniuk00",
    content:
      "I was not expecting a year ago, that my anti-AI colleagues would thank me a year later, for persuading them to try T2 Code Beta, that really helped them with organizing their workflows. \n\nFantastic product by @jullerino and @theo. Go try it out if you haven’t yet!",
    excerpt:
      "My anti-AI colleagues thanked me for persuading them to try T2 Code Beta. Fantastic product.",
    link: "https://x.com/kostyniuk00/status/2052041388179468521",
  },
  {
    handle: "Josikinz",
    content:
      "T2 code is better because it’s like if the codex Mac app didn’t make my computer run like shit 😋",
    link: "https://x.com/Josikinz/status/2030367951694745870",
  },
  {
    handle: "mil000",
    content: "T2 code saved my relationship!",
    link: "https://x.com/mil000/status/2030120041451246071",
  },
  {
    handle: "pcstyle53",
    content:
      "the fact that @theo's team got the terminal in t2 code so good that you can use advanced TUIs inside it is insane to me",
    excerpt:
      "...got the terminal in t2 code so good that you can use advanced TUIs inside it is insane to me",
    link: "https://x.com/pcstyle53/status/2080949310401757306",
  },
  {
    handle: "serhiyhvala",
    content:
      "Now it’s the best app I’ve ever used. I can’t imagine my workday without it. I even cancelled my Cursor subscription. I just don’t need it anymore.\n\nIf you tried it once and bounced, give it a second chance.",
    excerpt: "If you tried it once and bounced, give it a second chance.",
    link: "https://x.com/serhiyhvala/status/2115375016061608018",
  },
] satisfies Tweet[];

/** A tweet by its author. Give the status id when the author is in the list more than once. */
export function tweetBy(handle: string, id = ""): Tweet {
  const tweet = tweets.find((entry) => entry.handle === handle && entry.link.endsWith(id));
  if (!tweet) throw new Error(`No tweet from @${handle} ${id}`);
  return tweet;
}
