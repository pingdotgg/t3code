// The wording of the phone's sources: the fork's (fork/rebrand.ts), and the few names only the phone says.
const { rebrand } = require("../rebrand.ts");
const { NOWHERE, PRODUCT, SERVER_PORT } = require("../ids.ts");

const PHONE = [
  // The name alone, passed as a word or at the end of one.
  [/(?<=["'`])T3(?=["'`])/g, PRODUCT],
  [/\b(Open|in) T3\b(?! Code)/g, `$1 ${PRODUCT}`],
  // The example of a server's address has the fork's port.
  [/"192\.168\.1\.100:3773"/g, `"192.168.1.100:${SERVER_PORT}"`],
  // Upstream's sample machines.
  [/\b(?:[a-z0-9-]+\.)+t3\.sh\b/g, NOWHERE],
];

exports.phoneWords = (source, file) =>
  PHONE.reduce((text, [pattern, word]) => text.replace(pattern, word), rebrand(source, file));
