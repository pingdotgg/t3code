export type MascotMood = "idle" | "working" | "done" | "error";

export function mascotMood(status: string | null | undefined): MascotMood {
  switch (status) {
    case "running":
      return "working";
    case "completed":
      return "done";
    case "failed":
      return "error";
    default:
      return "idle";
  }
}
