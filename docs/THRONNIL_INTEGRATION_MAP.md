# ThronNIL — PavelAI integration map

## Product boundary

ThronNIL is the new product identity and primary application. The T3 Code source provides the desktop/web/mobile shell, coding-agent sessions, terminal, browser, Git worktrees and diff review. The PavelAI backend remains a separate service until its APIs are integrated behind native ThronNIL screens.

This is an independent fork of the MIT-licensed T3 Code source. ThronNIL must not use T3 names, logos, package listings or imply affiliation with T3 Tools.

## Verified source locations

- Primary application: `pegharam/new_pavelai` (T3 Code-derived monorepo).
- PavelAI API and existing static workspace: `pegharam/Backend_PavelAI`.
- The existing backend-served workspace entry is `/app`; its static client is `pavelai/frontend/index.html` plus `pavelai/frontend/assets/app.js` and `app.css`.
- `pegharam/Dashboard_PavelAI` contains a static public website at its root, not the authenticated workspace implementation.
- `Desktop_App_PavelAI` is a separate Tauri desktop wrapper and is not the target application.

## Existing authenticated backend capabilities

The FastAPI application registers these user-owned domains:

- Authentication and account: `/auth` (including login, registration, verification and current-user endpoints).
- Agents: `/agents` CRUD.
- Projects: `/projects` CRUD.
- Teams and hierarchy: `/teams`, `/hierarchy`, and dashboard hierarchy operations.
- Tasks: `/tasks` CRUD, execution, review and dependency operations.
- Master orchestration: `/master` project intake and planning.
- Dashboard read models: `/dashboard/overview`, activity, logs and project monitoring.
- Connections, provider OAuth, plugins and bridge integrations.

All user-owned API operations must keep the backend's authenticated tenant scoping. The browser must never submit or override an owner user ID.

## Integration rules

1. Build native ThronNIL React routes and components; do not make the legacy static workspace the permanent UI.
2. Keep the T3-derived agent session, terminal, Git and diff workflows available as first-class workspace surfaces.
3. Add a dedicated PavelAI API adapter with an explicit configurable API origin. Keep PavelAI JWT authentication separate from the T3/Clerk identity until a deliberate identity bridge exists.
4. Store credentials only in an appropriate secure session boundary. Never log access tokens, API keys, OAuth tokens or bridge secrets.
5. Every dashboard count, progress state, activity row and connector status must come from an authenticated backend response or a real local integration.
6. Keep destructive operations, execution, publishing and external side effects behind the backend's authorization and explicit user approval requirements.

## Feature truth table

| Workspace | Verified current state | ThronNIL implementation requirement |
| --- | --- | --- |
| Agents, teams, hierarchy | Authenticated backend APIs and existing legacy workspace views | Native T3-style agent and team screens using live API data |
| Projects and prompt intake | Project CRUD and master project intake/planning APIs | Native project overview, brief, plan and monitoring screens |
| Tasks, execution, review, dependencies | Backend APIs exist | Native task graph, execution state, review and dependency UI |
| Terminal, Git, code diffs | Present in the T3-derived application | Preserve and connect these surfaces to the selected ThronNIL project/worktree |
| Connections and model routing | Backend connection/provider APIs exist; T3 has its own provider integrations | Define provider ownership and routing boundaries before unifying credentials |
| Background tasks and activity | Persisted dashboard activity/logging and task state exist; durable long-running worker gaps remain | Show persisted status, blockers and measured progress only |
| Library / Playbook | Audit identifies asset-library and shared-knowledge gaps | Implement real storage, search, metadata, retrieval and review before exposing as complete |
| Create | Artifact generation and Blender connector are incomplete | Add only after real generation and permission-scoped connector contracts exist |
| Games / Roblox Studio | UI entry points exist in the old workspace; real connector is unavailable | Do not show fake sessions, assets, playtests or publish controls |
| LiveOps / Market | Some monitoring/event feeds exist; game telemetry and market intelligence are incomplete | Build only from verified data sources, with source attribution and truthful empty states |

## Acceptance gates

- Type-safe API contracts and tenant-isolation tests for every new route.
- Auth expiry, offline, loading, empty and error states.
- Browser tests for navigation, responsive layout, keyboard access and session recovery.
- No placeholder data, fabricated activity, fake connected states or inert controls.
- Full build and test suite run in the target workspace before merging or releasing.
