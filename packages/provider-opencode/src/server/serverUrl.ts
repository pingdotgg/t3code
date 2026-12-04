/** Splits a configured server URL so endpoint paths extend its path and its query stays a query. */
export const splitServerUrl = (configured: string) => {
  const url = new URL(configured);
  return { baseUrl: `${url.origin}${url.pathname.replace(/\/+$/, "")}`, query: url.searchParams };
};
