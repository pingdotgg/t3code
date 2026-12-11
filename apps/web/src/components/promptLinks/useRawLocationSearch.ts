import { useLocation, useRouter } from "@tanstack/react-router";

// The router's searchStr has already parsed and reserialized JSON values (`prompt=123`, `prompt="hi"`).
// Read the history entry's own query unless a pending navigation has moved history past the router.
export function useRawLocationSearch() {
  const router = useRouter();
  return useLocation({
    select: (location) => {
      const entry = router.history.location;
      return entry.state.__TSR_key === location.state.__TSR_key ? entry.search : location.searchStr;
    },
  });
}
