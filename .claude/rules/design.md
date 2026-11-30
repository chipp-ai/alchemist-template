---
name: design
description: Design system — design.json is the only source of the app's look; presets, the curated font catalog, the /#/design sheet, and the rules for adding components. Load when touching web/src/design, app.css, any *.svelte styling, or when the user talks about fonts, colours, vibe or brand.
paths:
  - "web/src/design/**"
  - "web/src/app.css"
  - "web/src/routes/Design.svelte"
  - "web/src/**/*.svelte"
  - "src/services/design.service.ts"
  - "scripts/design.ts"
---

# Design system

Before any UI change: read `docs/style.md` (write it for the project first
when it is missing or marked `template-default`) and follow the loop in
`docs/conventions/style-loop.md`: library parts re-skinned with the style
file's tokens, layout spec in words, build, screenshot, then fix five things
a default shadcn page also has, and repeat until there are none.

Authoritative for how the app looks. The full playbook for TALKING about
design with a user (which preset for which words, typography and colour
principles, the conversation loop) is `docs/design-principles.md`; read it
when the request is aesthetic.

## One file

`web/src/design/design.json` is the only source of the look.
`web/src/design/apply.ts` turns it into a `<style id="design-tokens">` block
before the app mounts and injects the single Google Fonts `<link>`. It writes
the `--brand-*` variables (`--brand-primary/-accent/-neutral`,
`--brand-font-heading/-body`, `--brand-radius-scale` + `data-radius-scale`,
`--brand-primary-contrast`); every derived token in `app.css` reaches the
brand through `var()`. The platform's `brand-loader.js` applies the app
name, logo, favicon and gradient from brand.json. Once the app's look lives
in code (the platform moves each app on its own), brand.json carries no
colour, font or radius, so nothing overrides design.json. An app that has
not moved yet still gets them in brand.json from the Brand panel, and the
loader's legacy path applies them on top. To change a colour, font or
radius, edit design.json.
`web/src/app.css` remains the token + component contract documented in
`web/DESIGN.md` (color-mix ramps, `[data-theme="dark"]`, `[data-radius-scale]`,
motion); design.json feeds it and never replaces it.

- **Change the look by changing design.json**, through one of:
  `deno task design apply <preset>` / `set <path> <value>`, the `/#/design`
  page's "Save to project", or `PUT /api/dev/design`. All three validate.
- **Never** edit `app.css` token values, add a `<link>` for a font, or put
  a `font-family` / hex colour in a component to change the look.
- **Dark mode is the user's toggle** (`theme.svelte.ts`, default light,
  never OS-inferred). `mode: "dark"` in design.json means the palette is
  dark by construction and is emitted under both themes; a light design
  gets `app.css`'s dark block under the toggle.
- **Radius presets map to the brand v3 personality**: none/sm → sharp,
  md → soft, lg/pill → round (`RADIUS_SCALE_LABEL`); concrete `--radius-*`
  and `--radius-control` are emitted too. Controls use `--radius-control`.
- **Every component reads tokens** (`var(--color-*)`, `var(--font-*)`,
  `var(--radius-*)`, `var(--space-*)`, `var(--text-*)`,
  `var(--border-width)`, `var(--shadow-*)`). A literal hex or family name in
  `web/src/**/*.svelte` is a bug unless it is a third-party brand mark
  (the Google "G" logo).

## Presets + fonts

- `web/src/design/presets.ts`: ten complete designs with `vibe` words
  (`matchPresets(text)`), `suits`, and a `rationale`. Every preset passes
  `validateDesign` with zero errors; a new preset must too (pinned by
  `src/__tests__/services/design.test.ts`).
- `web/src/design/fonts.ts`: the curated Google Fonts catalog with real
  weight lists. Families outside it work but load at 400/700 only. Add a
  family with the weights it actually ships; the Google CSS API rejects a
  weight that does not exist.
- The runtime requests only the weights the design renders
  (`fontRequestsFor`); the font browser loads glyph-subset specimens
  (`loadFontSpecimen`). Do not preload the whole catalog.

## Tokens

`web/src/design/tokens.ts` derives everything from five colours + shape +
type + density. Borders, muted text, hover, soft tints and button label
colour are computed (60/30/10, ink-at-alpha, contrast-chosen labels).
`validateDesign` enforces WCAG 2.2 AA: text on canvas and on surface ≥
4.5:1 are hard errors; weak button labels and a primary under 3:1 against
the canvas are warnings. Keep the module dependency-free: the Deno API
imports it too.

Use only tokens `app.css` defines. The spacing scale is named
(`--space-xs` to `--space-3xl`); numbered tokens like `var(--space-1)` do not
exist, and a rule that uses one silently falls back to nothing. A new token gets a dark-mode
value in the same change.

## Check every changed screen at two sizes

Before you report, view each changed screen at 375x812 and at 1280x713, in
light and dark. Cite `document.scrollingElement.scrollWidth <= innerWidth` at
375 (no sideways scroll), every control reachable without scrolling a hidden
panel at 1280x713, and a visible focus ring.

## Components

- The sheet at `/#/design` renders every shipped component. **Adding a
  component means adding it to the sheet** in the same change, with a
  `data-testid="design-sheet-<component>"`.
- Global classes live in `app.css` (upstream kit + the "design.json
  extensions" section at the bottom): `.btn` (+ `-primary/-secondary/-ghost/
  -danger/-link`, `-sm/-lg`, `[data-loading]`), `.input .select .textarea
  .label .help-text .form-field .checkbox .radio .switch`, `.card .card-title
  .stat-card .divider`, `.badge` (+ `-accent/-highlight/-success/-warning/
  -danger`), `.alert` (+ `-info/-error/-success/-warning`), `.tabs .tab`,
  `.list-rows .list-row .list-row-main .list-row-title .list-row-meta
  .list-row-actions`, `.table-wrap .table`, `.avatar`, `.page-header
  .page-title .page-subtitle .section-title .subsection-title .text-muted
  .empty-state .stack .row`; `.skeleton*`, `.reveal`, toasts live in
  `motion.css`.
- Route-scoped `<style>` is for layout of that route only. If a rule would
  apply to a second route, it belongs in `app.css` as a class.
- Controls use `--radius-control`; cards use `--radius-lg`. Under the `pill`
  preset controls are round and cards are not; do not special-case.
- Once the app's look lives in code, nothing overrides `--brand-primary`,
  `--brand-accent`, `--brand-neutral` at runtime. Derived tokens still
  reference them through `var()`, so keep that indirection when adding
  colour tokens.
- Mobile and touch rules (hover media query plus `:active`, `.icon-btn`,
  16px fields, `inputmode`, `dvh`/`svh`, safe-area insets) are in
  `web/DESIGN.md` "Mobile and touch" and pinned by
  `src/__tests__/mobile-guardrails.test.ts`. Follow them on every new page.
