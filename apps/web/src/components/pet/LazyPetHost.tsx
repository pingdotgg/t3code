import { lazy, Suspense } from "react";

const PetHost = lazy(() => import("./PetHost").then((mod) => ({ default: mod.PetHost })));

export function LazyPetHost() {
  return (
    <Suspense fallback={null}>
      <PetHost />
    </Suspense>
  );
}
