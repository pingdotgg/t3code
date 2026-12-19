# PavelAI desktop product direction

PavelAI is an independent product built on this codebase. Do not expose T3 Code product branding in the shipped app. Keep upstream package scopes and internal identifiers where changing them would create needless compatibility risk.

## Experience

The desktop app combines two complementary ideas:

- The PavelAI Studio workflow: Home, Lead, Review, Library, Create, Games, LiveOps, Pitches, Asset Packs, and Market.
- The T3-style agent workspace: persistent conversations, project context, model/provider selection, streaming runs, approvals, terminal, diffs, source control, and background work.

These are not competing apps or separate shells. Studio areas should be real destinations in one coherent workspace and should reuse the agent runtime where it adds value. Keep agent conversations and project context available across Studio workflows; do not reduce the product to a generic chat wrapper.

## Visual direction

Use T3 Code's visual language as the foundation, not its product identity:

- Dark-first, near-black/charcoal surfaces with restrained neutral borders.
- Clear blue as the primary interactive accent (the existing T3 dark palette's blue family is the reference); reserve saturated color for active states, focus, progress, and meaningful status.
- Compact, information-dense desktop layout, calm typography, crisp hierarchy, restrained radii, and consistent spacing.
- Keep the useful PavelAI Studio information architecture and domain content. Adapt its cards, workflows, and creative-production context to the T3 workspace shell rather than blindly copying either interface.
- Avoid decorative gradients, excessive glass effects, oversized empty hero panels, and gratuitous animation. Respect reduced motion and preserve keyboard accessibility.

## Brand assets

The visible product name is **PavelAI**. Until final identity artwork is supplied, use a simple neutral placeholder mark; do not reuse T3 marks, wordmarks, or icons. Keep the placeholder isolated so it can be replaced without changing layout.

## Implementation constraints

- Preserve real provider, project, thread, permission, and source-control behavior while changing presentation.
- Do not introduce fake data, nonfunctional navigation, mock controls, or decorative buttons.
- Maintain responsive behavior, accessibility, localization, and performance.
- Windows packaging must use WiX. Do not add NSIS targets or dependencies.
