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
