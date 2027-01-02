/** Splits a configured server URL so endpoint paths extend its path and its query stays a query. */
export const splitServerUrl = (configured: string) => {
  if (!URL.canParse(configured)) return { baseUrl: configured, query: new URLSearchParams() };
  const url = new URL(configured);
  return { baseUrl: `${url.origin}${url.pathname.replace(/\/+$/, "")}`, query: url.searchParams };
};
