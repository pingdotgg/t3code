export const draftHeadingLayout: (
  headerInset: number,
  viewportHeight: number,
  availablePadding: number,
) => {
  paddingTop: number;
  keyboardDismissMode: "on-drag" | "interactive";
  useSpacers: boolean;
} = () => ({
  paddingTop: 24,
  keyboardDismissMode: "on-drag",
  useSpacers: true,
});
