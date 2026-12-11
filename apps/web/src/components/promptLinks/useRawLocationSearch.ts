import { useLocation, useRouter } from "@tanstack/react-router";

export function useRawLocationSearch() {
  const router = useRouter();
  const location = useLocation();
  // The router's searchStr has already parsed and reserialized JSON values.
  return router.history.location.pathname === location.pathname
    ? router.history.location.search
    : location.searchStr;
}
