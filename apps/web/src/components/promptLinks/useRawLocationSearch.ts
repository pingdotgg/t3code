import { type ParsedLocation, useLocation, useRouter } from "@tanstack/react-router";

// The router's searchStr and href have already parsed and reserialized JSON values (`prompt=123`,
// `prompt="hi"`). Read the history entry's own URL unless a pending navigation has moved history
// past the router. Navigating to a prompt link must go through `router.history` for the same reason.
function useRawLocation(field: "search" | "href", fallback: (location: ParsedLocation) => string) {
  const router = useRouter();
  return useLocation({
    select: (location) => {
      const entry = router.history.location;
      return entry.state.__TSR_key === location.state.__TSR_key ? entry[field] : fallback(location);
    },
  });
}

export function useRawLocationSearch() {
  return useRawLocation("search", (location) => location.searchStr);
}

export function useRawLocationHref() {
  return useRawLocation("href", (location) => location.href);
}
