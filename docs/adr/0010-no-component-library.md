---
spoor_id: 78023367-4f85-4da1-aaa6-4dc8167cee32
---
# ADR-0010: Hand-rolled Tailwind UI on native HTML elements, no component library

- **Status:** Accepted
- **Date:** 2026-10-12
- **Deciders:** Claude; UI scope agreed with Ladislav Soukup
- **Tags:** frontend, dependencies

## Context

The UI is a small internal tool: tables, forms, a few dialogs and menus. shadcn/ui would add
a CLI that pulls registry code and primitive libraries at their latest versions, which sits
badly with the release-age rule and adds churn.

## Decision

We will build a small set of our own components (button, input, select, badge, card, table,
dialog, toast) with Tailwind 4, using native elements (`<dialog>`, `<details>`, `<select>`,
`<form>`) for behaviour and accessibility. Icons come from `lucide-react`; class merging uses
`clsx` and `tailwind-merge`.

## Consequences

- Zero UI runtime dependencies beyond icons and class helpers; everything is in the repo.
- Less polish than a design system; acceptable for an internal operator tool.
- If the UI grows beyond simple forms and tables, revisit with a pinned shadcn import.

## Alternatives considered

- **shadcn/ui** — strong accessibility defaults, but CLI-driven dependency churn.
- **A full React component library (MUI, Mantine)** — heavy for a handful of screens.
