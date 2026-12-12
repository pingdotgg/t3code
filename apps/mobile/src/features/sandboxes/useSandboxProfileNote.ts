import { useGT } from "gt-react-native";

/** The short note beside a profile that says why it is offered first. */
export function useSandboxProfileNote(
  reason: (name: string) => "project" | "last-used" | "default" | null,
) {
  const gt = useGT();
  return (name: string): string | null => {
    switch (reason(name)) {
      case "project":
        return gt`Project default`;
      case "last-used":
        return gt`Last used`;
      case "default":
        return gt`Default`;
      case null:
        return null;
    }
  };
}
