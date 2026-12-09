import { FolderCodeIcon } from "lucide-react";
import { createElement, lazy, Suspense } from "react";

// Keep the dynamic import of lucideIconByName inside this lazy boundary so Vite emits the
// large lucide preload dependency table here instead of in eager boot chunks.
const LucideIconByName = lazy(() =>
  import("../lib/lucideIconByName").then(({ lucideIconByName }) => ({
    default: function LucideIconByName(props: {
      readonly name: string;
      readonly className: string;
    }) {
      return createElement(lucideIconByName(props.name) ?? FolderCodeIcon, {
        className: props.className,
      });
    },
  })),
);

export default function ProjectLucideIcon(props: {
  readonly name: string;
  readonly className: string;
}) {
  return (
    <Suspense fallback={<FolderCodeIcon className="size-full text-inherit" />}>
      <LucideIconByName name={props.name} className={props.className} />
    </Suspense>
  );
}
