// The wording of the phone's sources: the fork's (fork/rebrand.ts), and the few names only the phone says.
const { rebrand } = require("../rebrand.ts");
const { DISPLAY_NAME, NOWHERE, PRODUCT, SERVER_PORT } = require("../ids.ts");

/** What the header's brand title is read out as, which upstream passes in: the name it shows (fork/ids.ts). */
const SHOWN = [
  [
    /(?<=\$\{\{ (?:product|appName): )"T3 Code"(?= \}\}, (?:\$\{\{ title: tabTitle \}\}|Threads)`)/g,
    JSON.stringify(DISPLAY_NAME),
  ],
];

const PHONE = [
  // The name alone, passed as a word or at the end of one.
  [/(?<=["'`])T3(?=["'`])/g, PRODUCT],
  [/\b(Open|in) T3\b(?! Code)/g, `$1 ${PRODUCT}`],
  // The example of a server's address has the fork's port.
  [/"192\.168\.1\.100:3773"/g, `"192.168.1.100:${SERVER_PORT}"`],
  // Upstream's sample machines.
  [/\b(?:[a-z0-9-]+\.)+t3\.sh\b/g, NOWHERE],
];

const applied = (rules, text) =>
  rules.reduce((out, [pattern, word]) => out.replace(pattern, word), text);

exports.phoneWords = (source, file) => applied(PHONE, rebrand(applied(SHOWN, source), file));
