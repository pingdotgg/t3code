import { createLucideIcon } from "lucide-react";

// Tabler's user-exclamation; Lucide has no person with an exclamation mark.
export const UserExclamationIcon = createLucideIcon("user-exclamation", [
  ["path", { d: "M8 7a4 4 0 1 0 8 0a4 4 0 0 0 -8 0", key: "head" }],
  ["path", { d: "M6 21v-2a4 4 0 0 1 4 -4h4c.348 0 .686 .045 1.008 .128", key: "body" }],
  ["path", { d: "M19 16v3", key: "bar" }],
  ["path", { d: "M19 22v.01", key: "dot" }],
]);
