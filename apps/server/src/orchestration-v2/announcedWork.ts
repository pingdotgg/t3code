const ANNOUNCE = [
  /\b(I'?ll|I will|I'?m going to|I'?m starting|I start|I begin|I'?m moving on|I move on)\b(?!\s+(leave|keep|wait|hold|let|stay|need))[^.?!\n]{0,140}\b(now|next|right away|straight away|first|today|soon|shortly)\b/i,
  /^(next|now|first|then),? (I'?ll|I will|I'?m going to|I'?m)\b(?!\s+(leave|keep|wait|waiting|hold|let|stay|need))/i,
  /\bI'?m (starting|moving on)\b/i,
  /\bunless you'?d (rather|prefer)\b/i,
  /\bif you (want|like)\b[^.?!\n]{0,80},? I(?:'ll| will)? (start|do|build|add|write|fix|make|run|take)\b/i,
  /\b(shall|should) I (start|begin|go ahead|proceed|build|do|continue|add|implement|fix|write|run|make|set up|take)\b/i,
  /\b(want|like) me to (start|go ahead|proceed|build|do|continue|add|implement|fix|write|run|make|set up|take)\b/i,
];
// Outward-facing, irreversible or paid acts, and exposed services, wait for the user's yes.
const NEEDS_YES =
  /\b(send|sends|sending|reply|post|publish|merge|buy|order|pay|purchase|checkout|delete|deleting|wipe|format|drop|rm\b|force[- ]push|balance|reboot|refund|cancel (the|his|your) |sign[- ]?ups?|email|mail|bid|auction|card|paid|server|port|expose|phone)/i;
const WAITS =
  /\b(when|once|after|as soon as|until)\b[^.?!\n]{0,80}\b(back|done|finish|finishes|is free|idle|finished|lands|landed|green|completes|completed|returns|arrives|is live|deployed|ready|answers|replies|reports|confirms|comes|says|is there|exists)\b|\b(the )?next (deploy|run|message|time|turn|alert)\b|\b(this evening|tonight|tomorrow|in the morning|later today|as soon as)\b/i;
const ON_REPLY = /\b(tell me|let me know|if you (say|pick|choose))\b/i;
const CHOICE_BETWEEN = /\b(or|which|recommended)\b/i;

/**
 * The sentence near the end of a turn's final message that announces or offers work the agent
 * could start itself, or null. Only the last six sentences count, since a turn's ending says
 * what comes next.
 */
export function announcedWork(text: string): string | null {
  // Quoted text describes someone's words, not this agent's plan.
  const tail = text
    .slice(-900)
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^\s*>.*$/gm, " ")
    .replace(/"[^"\n]*"|\u201c[^\u201d\n]*\u201d|`[^`\n]*`/g, " ");
  const sentences = tail
    .split(/(?<=[.?!])\s+|\n+/)
    // Emphasis markers would hide a closing "?" from the choice check.
    .map((sentence) => sentence.replace(/[*_]+/g, "").trim())
    .filter((sentence) => sentence.length > 0)
    .slice(-6);
  for (const sentence of sentences) {
    if (!ANNOUNCE.some((pattern) => pattern.test(sentence))) continue;
    if (NEEDS_YES.test(sentence) || WAITS.test(sentence) || ON_REPLY.test(sentence)) continue;
    if (sentence.endsWith("?") && CHOICE_BETWEEN.test(sentence)) continue;
    return sentence;
  }
  return null;
}
