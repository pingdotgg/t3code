/**
 * The query string of a prompt link's fields, in the shape `parseNewThreadLink` reads. Kept out
 * of NewThreadLinkView so App can tell a link apart without loading that page.
 */
export const promptLinkSearch = (fields: {
  readonly prompt?: string | undefined;
  readonly repo?: string | undefined;
  readonly pr?: string | undefined;
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
}): string => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) params.set(key, value);
  }
  return params.toString();
};
