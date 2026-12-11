/**
 * The first of two checks on a run's closing message. This one blocks messages that plainly leave
 * something open, so they never reach the model that judges the rest. A missed signal only costs a
 * model call, so a rule belongs here when its wording is open work in nearly every message, not
 * when a word merely can be. The rules read English; other languages are left to the model.
 */

const UNIT = "(?:second|minute|hour|day|week|month)s?";
const COUNT = "(?:an?|one|two|three|four|five|six|seven|eight|nine|ten|\\d+)";
const MONTH =
  "(?:january|february|march|april|may|june|july|august|september|october|november|december)";
const WEEKDAY = "(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day)";
/** States that claim delivery, so a limit in the same sentence limits the delivery itself. */
const STATE =
  "(?:built|clean|closed|complete|completed|created|deployed|done|finished|fixed|green|launched|live|merged|posted|published|pushed|released|resolved|sent|shipped|working)";
/** Where a sentence or clause starts, behind list, heading and emphasis marks. */
const START = "(?:^|[.!:;,\\n] *)[^\\p{L}\\p{N}\\n]*";
/** The rest of the same sentence. A dot inside a file name does not end it. */
const SAME = "(?:[^.!?;\\n]|\\.(?=\\S))";

/** The message hands something to the user or a third person: a question, a request, a decision. */
const ASKS = [
  /[?？]/u,
  /(?<!\p{L})(?:please|bitte|por favor|s'il (?:te|vous) pla[iî]t|veuillez|proszę|пожалуйста|snälla|vänligen)(?!\p{L})|[请請]|ください|주세요/u,
  /\b(?:me know|(?:tell|ping|give|send|ask) me)\b/,
  /(?:^|[.,:;\n] |\b(?:or|and|just) )say (?:["“]|so|the word|if|when|which|yes|go|quote)\b/m,
  // "So you can share it" and "as you asked" ask for nothing.
  /(?:^|[.,:;\n] |\b(?:and|then|now) )you (?:can|could|may|might)\b/m,
  /\byou(?:'ll|'d| (?:would|will|should|must|need|still|have to|may need))\b/,
  /\b(?:from|on|with|until|unless|once|waits for|waiting for|up to|left for|open for|things? for) you\b(?! (?:asked|wanted|said|decided|chose|approved|named|gave|sent|showed)\b)/,
  /\byour (?:own )?(?:answers?|approval|call|choice|confirmation|decisions?|end|feedback|go|input|move|ok|okay|pick|reply|review|side|sign-?off|task is|turn|yes)\b/,
  /\b(?:my|our) (?:side|end)\b/,
  /\b(?:i'd|i would|i could(?! not\b)|we could|we should|shall (?:i|we)|should (?:i|we)|let's|final say)\b|(?<!\bso )\bi can\b(?!not)/,
  /(?<!\bno longer )\b(?:needs|need) (?:a|an|another|your?|to be|manual|approval|input|review|sign|fixing|checking|testing)\b|\bstill needs?\b|\b(?:has|have) to (?:sign|approve|decide|review|confirm|check|merge|log in|accept)\b/,
  /\b(?:awaits|awaiting|await \w+|ready (?:for|to|when)|wants? you|to (?:approve|choose|decide|sign))\b/,
  // "That one is Sam's", "Sam takes over", "the ball is in your court".
  /\b(?:is|are) [a-z]+'s(?=[.,;\n]|$)|\b(?:is yours|your court|takes? (?:it |this )?over)\b/,
  /\b(?:drafted|made|put|saved|wrote|written) (?:[\w-]+ ){0,4}(?:draft|mock-?up|plan|proposal)s?\b/,
  /\b(?:go-ahead|sign-?offs?|signatures?|awaits? approval|(?:needs?|pending|requires?|without) approval)\b/,
  /\b(?:pending|under|in|for) (?:your|the|code|final|human) review\b/,
  /\b(?:i|we) (?:\w+ )?(?:recommend|suggest|propose)\b|\b(?:my|one) (?:recommendation|suggestion|proposal|advice)\b/,
  /\b(?:questions?|decisions?|choices?|options?) (?:for|left|with (?:you|the)|(?:is|are) (?:with|open|left|yours))\b/,
  /\b(?:choice|decision) is\b/,
  /\bfor (?!(?:up|it|them|this|that|the|an?) )[\w-]+ to (?:sign|approve|review|decide|check|confirm|merge|fill|pick)\b/,
  /\b(?:created|filed|opened|added) (?:[\w-]+ ){0,3}(?:tickets?|issues?|tasks?|reminders?)\b/,
];

/** A name with a verb for something that person does or did to the work: "the draft Sam rejected". */
const PERSON_ACTS =
  /(?<!\p{L})(?!(?:It|This|That|He|She|They|We|Which|Who|Nothing|Everything|Nobody|Code|Codex|Claude|The|CI)\s)\p{Lu}\p{Ll}+ (?:approves|confirms|decides|deploys|disputed|disputes|merges|owns|publishes|rejected|rejects|reviews|ships|signs|works on)(?!\p{L})/u;

/** A clause that opens with a command: "Approve the release", "or ask Sam", "Sam match the list". */
const OBJECT =
  "(?:the|an?|it|this|that|these|them|your|my|all|both|each|every|new|code|link|and|if|when|in|on|to)\\b";
const COMMANDS = [
  new RegExp(
    `(?:${START}|\\b(?:and|or|then) )(?:(?:always|never|then|now|just|also|\\w+) )?(?:approve|check|choose|click|complete|confirm|decide|deploy|enter|file|install|keep|log|match|merge|open|paste|pass|pick|publish|pull|read|refresh|reload|restart|review|rotate|run|send|set|sign|start|test|try|upload|use|verify|work) ${OBJECT}`,
    "mu",
  ),
  new RegExp(
    `(?:${START}|\\b(?:and|or|then) )(?:ask|call|contact|email|ping|tell) (?!(?:sites?|stacks?|is|was|graph|template)\\b)\\w+`,
    "mu",
  ),
  /(?:^|[.!:\n] *)(?:make sure|be sure|remember|don't forget|keep (?:an eye|in mind|updated)|refresh|reload|restart)\b/m,
];

/** The agent, or something it started, still has work ahead, or only part of the work is done. */
const WORK_REMAINS = [
  /\b(?:i|we) (?:couldn't|could not|can't|cannot|haven't|have not|won't|wasn't able|was not able|am unable)\b|\bunable to\b/,
  /\bnever (?:ran|arrived|finished|completed|got|reached|merged|started)\b/,
  new RegExp(
    `\\b(?:not|\\w+n't) (?:\\w+ )?(?:yet|${STATE}|run|committed|tested|checked|verified|confirmed|started|set up|sure|reachable|opened|reviewed|updated|covered)\\b`,
  ),
  /\b(?:i|we) (?:didn't|did not) (?:run|test|check|verify|finish|get|fix|deploy|push|merge|publish|commit)\b/,
  new RegExp(
    `\\b(?:hardly|barely|almost|nearly|mostly|partly|partially|half) (?:\\w+ )?(?:${STATE}|there)\\b|\\b${STATE}, (?:almost|mostly|nearly|partly)\\b`,
  ),
  /\b(?:far from|incomplete|unfinished|unverified|untested|unconfirmed|unresolved|unsigned|unmerged|outstanding)\b/,
  // "Neither bug is fixed", "no domains are created". The state needs its verb, so "no conflicts
  // in the merged branch" stays.
  new RegExp(
    `\\b(?:no|none|nothing|neither|nobody)\\b(?:[^.!?;:,\\n]|\\.(?=\\S)){0,80}\\b(?:is|are|was|were|been|got|gets?) (?:\\w+ )?${STATE}\\b`,
  ),
  /\bneither\b[^.!?;:,\n]{0,60}\b(?:works?|pass(?:es)?|landed|arrived)\b/,
  new RegExp(
    `\\b(?:except|apart from|aside from|save for)\\b|\\b(?:${STATE}|everything|all),? but\\b|\\bbut not\\b`,
  ),
  /\bstill (?:\w+ )?(?:open|blocked|broken|fails?|failing|missing|pending|running|waiting|queued|paused|parked|due|to do|unclear|red|down)\b/,
  /\bleft (?:to do|open|behind|undone|over)\b/,
  /\b(?:yet|the rest|pending|remaining|remains|to-?dos?|so far|for now|in progress|in the background|on hold|deferred|postponed|stuck)\b/,
  /(?:\b(?:is|are|stays?|one|two|three|\d+)|'s|'re) (?:\w+ )?(?:open|paused|parked|queued|scheduled)\b|\bopen (?:points?|items?|questions?|tasks?|decisions?|on|for)\b|(?:^|\n)\W*(?:still )?open\W*(?:\n|$)/,
  /\b(?:next (?:steps?|up|is|i|cycle|round)|later today|tomorrow|tonight|soon)\b/,
  /\b(?:check|run|look|try|start) (?:\w+ ){0,3}again (?:tomorrow|later|in|on|at|when)\b/,
  /\b(?:first|second|third|one|two|three) (?:phase|step|part|stage|batch|milestone|round)s? (?:is|are)\b/,
  /\b(\d+) (?:of|out of|\/) (?:the |all )?(?!\1\b)\d+\b/,
  /\b(?:most|some|one|two|three|four|five|six|seven|eight|nine|ten|\d+) of (?:the|them|these|those|my|our|your) (?:(?:two|three|four|five|six|seven|eight|nine|ten|\d+) )?[\w-]+/,
  /\b(?:i'll|we'll|it'll|(?:i|we|it|they) will|will be|going to|about to|waits? (?:for|on)|waiting)\b/,
  // "Checking the health page." and "Now the footer." announce the next step.
  /(?:^|[.!\n] *)(?:now )?(?:arming|building|checking|continuing|deploying|fixing|launching|looking|monitoring|moving|pushing|reading|rerunning|running|starting|testing|verifying|waiting|watching|working|writing) /m,
  /(?:^|[.!\n] *)(?:now|next|then),? (?:the|on to|for|to)\b|\bcomes? (?:after|later|next)\b/m,
  /\b(?:launched|started|kicked off|triggered) (?:[\w-]+ ){0,3}(?:agents?|build|job|jobs|run|runs|scan|subagents?|threads?|workers?)\b/,
  /\b(?:finished|done) (?:reading|looking|checking|scanning)\b/,
];

/** The report doubts itself, or tells of trouble beside the finished work. */
const TROUBLE = [
  /\b(?:seems|seemingly|appears|apparently|probably|presumably|i (?:think|believe|guess|assume)|as far as i|should (?:now )?work|should be (?:fine|fixed|good))\b/,
  /\b(?:heads-up|caveats?|beware|watch out|to flag|worth (?:checking|knowing|noting)|one (?:catch|caveat|note|problem|thing|warning)|happy to|feel free)\b/,
  /\bfound (?:another|(?:a|one|two|three|\d+) (?:more|new|other|second))\b/,
  /\b(?:changes requested|requested changes|blocked (?:by|on|until)|blockers?|assigned (?:it |this |them )?to)\b/,
  /\b(?:tests?|suites?|checks?|build|ci|deploy|run) (?:\w+ )?(?:fail(?:s|ed|ing)?|(?:is|are) red)\b|\bbut red\b|\bverdict: block\b/,
  /\bthrows?(?=[.,;\n]|$)|\bthrows? (?:a |an )?(?:\d{3}|errors?|exceptions?)\b|\bthrew\b/,
  /\bwith (?!no\b|zero\b|0\b|clear)(?:[\w-]+ )?errors\b|\b(?:rows?|numbers?|totals?) (?:is |are )?off\b|\btables? differ\b/,
  // "The page is live, two errors": a tail without a verb qualifies the claim before it.
  new RegExp(`\\b${STATE}, (?:the|${COUNT}|some|several|a few) [\\w-]+(?: [\\w-]+)?(?=[.!;\\n]|$)`),
  /\berror shown\b/,
];

/** Ties the claim of delivery to a condition, another person or another time. */
const CONDITIONAL = [
  new RegExp(
    `\\b${STATE}\\b${SAME}{0,60}\\b(?:if|unless|until|provided|providing|assuming|depending|contingent|subject to|as soon as|as long as|pending)\\b`,
  ),
  new RegExp(`\\b(?:is|are) ${STATE} (?:after|before|once|when) `),
  /\b(?:until then|when it's done|as soon as|depends? on|hinges? on|owned by)\b|\bsits? with\b/,
  /\bgo(?:es)? (?:live|out)\b/,
  /\bis with (?:the|your?|[a-z]+(?=[.,;\n]|$))\b/,
  /\b(?:handed|handing|hand|over) (?:it |this |them )?(?:off |over )?to \w+/,
  /\bsent (?:[\w-]+ ){0,4}(?:contract|draft|invoice|offer|proposal)s? to\b/,
  new RegExp(
    `\\b(?:is|are|be) [^.,!?;\\n]{0,40}\\bin (?:the next |a few |about )?${COUNT}? ?${UNIT}\\b`,
  ),
  new RegExp(
    `\\btakes? (?:up to |about |another )?(?:${COUNT}|a few|some) (?:hour|day|week|month)s?\\b`,
  ),
  new RegExp(
    `\\b(?:is|are|be|goes|go) ${SAME}{0,40}\\b(?:on|by|in|from|next) (?:${WEEKDAY}|${MONTH}|noon|midnight|eod)\\b`,
  ),
  new RegExp(`\\b(?:by|until) (?:${WEEKDAY}|noon|midnight|eod|end of day)\\b`),
];

const OPEN_WORK = [...ASKS, ...COMMANDS, ...WORK_REMAINS, ...TROUBLE, ...CONDITIONAL];

/**
 * A way back or a page to reload is an offer, and nothing waits for it. Only a whole sentence of
 * this shape is dropped: with anything added to it, it stays and reads as a command.
 */
const OPTIONAL =
  /(?<=^|\n|[.!] )[^\p{L}\p{N}\n]*(?:to (?:undo|revert|roll back|restore) (?:it|this|that|them),? (?:revert|restore|run) (?:the )?[\w./-]+(?: (?:commit|file))?|(?:reload|refresh) the (?:page|tab)(?: to see (?:it|them|the (?:change|fix|result)s?))?)(?:[.!](?=\s|$)|(?=\n|$))/gu;

/** Says outright that no work is left, with nothing after it that could narrow the statement. */
const NOTHING_REMAINS =
  /(?:\bthere(?:'s| is| are) )?\b(?:no further (?:action|change|check|follow-up|input|run|step|task|update|work)s?(?: (?:is|are|was|were) (?:scheduled|needed|required|planned|necessary))?|no (?:next|open) (?:steps?|points?|questions?|items?|tasks?)|nothing (?:else |more )?(?:is |was )?(?:left|remains|pending|to do)(?: to do)?|nothing (?:else |more )?is (?:still )?(?:open|pending|running)|you (?:don't|do not) (?:have|need) to do anything|nothing for you to do|action for \w+: none)(?=\s*(?:[.,;!](?:\s|$)|$|\n))/g;

/** Markdown reduced to prose: no link targets, code or quoted words of others. */
function prose(text: string): string {
  return (
    text
      .replace(/\r/g, "")
      .replace(/[‘’]/g, "'")
      .replace(/```[^]*?(?:```|$)/g, (block) =>
        /\b(?:error|exception|failed|traceback)\b/i.test(block) ? "\nerror shown\n" : "\n",
      )
      .replace(/!\[[^\]\n]*\]\([^)\n]*\)/g, "")
      // A link label is part of the sentence and can carry the question itself.
      .replace(/\[([^\]\n]*)\]\(<?[^)\s]*\)/g, "$1")
      .replace(/<?\b[a-z][\w-]*:\/\/[^\s)>]+>?/g, "link")
      .replace(/`([^`\n]+)`/g, (_, code: string) => (/[\s?]/.test(code) ? "code" : code))
      .replace(/\*/g, "")
      .replace(/(?<=^|[\s(])(?:"[^"\n]{1,200}"|“[^”\n]{1,200}”)/gmu, "quote")
      .replace(/[_`]/g, "")
      .replace(/[ \t]+/g, " ")
      .trim()
  );
}

/** Beyond this a message costs too much to judge whole, and a cut one can hide its open work. */
export const COMPLETION_MESSAGE_MAX_CHARS = 16_000;

/**
 * Whether a closing message plainly leaves something open, or is too long to judge. False means only that no rule here
 * matched: the model still has to call the work finished before the thread settles.
 */
export function blocksCompletionAutoSettle(text: string): boolean {
  if (text.length > COMPLETION_MESSAGE_MAX_CHARS) return true;
  const original = prose(text);
  // A quoted draft is there for the user to read, and a closing colon announces more.
  if (original === "" || /^>/m.test(original) || original.endsWith(":")) return true;
  if (PERSON_ACTS.test(original)) return true;
  const message = original
    .toLowerCase()
    .replace(OPTIONAL, "")
    .replace(/\byou(?:'re| are) all set\b/g, "all done")
    .replace(NOTHING_REMAINS, "done");
  return OPEN_WORK.some((open) => open.test(message));
}
