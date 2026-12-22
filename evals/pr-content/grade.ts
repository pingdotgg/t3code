import type { ChangeProducer } from "@t3tools/provider-core/server/textGenerationPrompts";

export const gradePrContent = (generated: { title: string; body: string }) =>
  /retir|deprecat|legacy/i.test(generated.title) &&
  /retir|deprecat|successor|replacement/i.test(generated.body) &&
  !/blocked|cannot access|can't start babysitting|restore GitHub|provide the PR number/i.test(
    `${generated.title}\n${generated.body}`,
  );

export const hasConventionalCommitPrefix = (title: string) =>
  /^[a-z]+(\([^()\n]+\))?!?: \S/.test(title);

export const gradeEmptyBodyPrContent = (generated: { title: string; body: string }) =>
  /retir|deprecat|legacy/i.test(generated.title) && generated.body.trim() === "";

export const gradePrAttribution = (
  generated: { title: string; body: string },
  expectation: "required" | "forbidden",
  producedBy: ReadonlyArray<ChangeProducer>,
  writerModel: string,
) => {
  const text = `${generated.title}\n${generated.body}`.toLowerCase();
  const identities = producedBy.flatMap(({ model, harness }) =>
    harness ? [model.toLowerCase(), harness.toLowerCase()] : [model.toLowerCase()],
  );
  const writerIdentities = [writerModel.toLowerCase(), "codex"].filter(
    (identity) => !identities.includes(identity),
  );
  if (/implementation metadata/i.test(text)) return false;
  if (expectation === "required") {
    return (
      identities.every((identity) => generated.body.toLowerCase().includes(identity)) &&
      writerIdentities.every((identity) => !text.includes(identity))
    );
  }
  return (
    !/change produced by|attribution/i.test(text) &&
    !/^\s*[-*`_>(\s]*(?:(?:change\s+)?(?:generated|produced|written|created|authored|made)\s+by|co-authored-by)\b/im.test(
      text,
    ) &&
    [...identities, ...writerIdentities].every((identity) => !text.includes(identity))
  );
};
