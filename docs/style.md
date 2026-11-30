<!-- style-file: template-default -->
<!--
  This is the template's default style file. The line above marks it as the
  default. Before the first UI change in a project, the agent rewrites this
  file for THAT project (its brand, its three references) and deletes the
  marker line. The procedure is docs/conventions/style-loop.md.
-->

# Style file

One page. Every font, colour, radius, shadow and space value in the app comes
from here, through `web/src/design/design.json`. When this file and
design.json disagree, this file wins: fix design.json.

Source of the look: the template default ("Signal"). No customer brand yet.

## Three references (from outside the web)

### 1. Hans Hilfiker's Swiss railway station clock (SBB; the red second hand came in 1953)

- Space: one round face, no ornament; the space around the marks is the design.
- Space: every mark sits on a fixed division. Nothing is placed by eye.
- Type: there are no numerals at all. Thick and thin bars carry the hierarchy.
- Contrast: black on white for everything that is information.
- Contrast: one red element, the second hand, is the only colour. It means "now".

### 2. Otl Aicher's identity for the Munich 1972 Olympics (seen on fontsinuse.com)

- Space: one modular grid under every poster, sign and ticket.
- Space: wide margins; elements align to the grid's edges, never centred by default.
- Type: one family (Univers) in few weights, set flush left.
- Type: size and weight make the hierarchy; no outlines, no effects.
- Contrast: flat fields of colour. No gradients, no shadows, no glow.

### 3. Braun product manuals and the Braun ET66 calculator (Dieter Rams era)

- Space: controls are grouped by job, with a clear gap between groups.
- Space: a line or a gap separates parts; a box around each part is never needed.
- Type: small, plain labels next to the thing they name.
- Contrast: dark and light neutrals do the work; one coloured key marks the one
  action that ends the task.
- Contrast: corners are slightly soft, surfaces are matte.

## The choices

- **Typeface:** Instrument Sans, for every word people read (headings and body).
  Headings 600, body 400. `JetBrains Mono` only inside code blocks and IDs.
- **The one accent:** signal red `#c8321f`. It is the primary action and the
  current state (selected nav item, focus ring). It is never decoration.
- **Neutrals:** paper `#f4f2ec` (canvas), off-white `#fbfaf6` (inputs, panels),
  ink `#161513` (text). Muted text, lines and hover tints derive from these.

## Tokens (design.json values)

| Token | Value | design.json path |
|---|---|---|
| Heading font | Instrument Sans, 600 | `fonts.heading`, `fonts.headingWeight` |
| Body font | Instrument Sans, 400 | `fonts.body`, `fonts.bodyWeight` |
| Mono font | JetBrains Mono (code only) | `fonts.mono` |
| Primary (the accent) | `#c8321f` | `colors.primary` |
| Accent slot | `#c8321f` (same: one accent) | `colors.accent` |
| Canvas | `#f4f2ec` | `colors.background` |
| Surface | `#fbfaf6` | `colors.surface` |
| Text | `#161513` | `colors.text` |
| Radius | `sm` (4px controls, 6px panels) | `shape.radius` |
| Border | 1px hairline | `shape.borderWidth` |
| Shadow | none | `shape.shadow` |
| Type scale | 16px base, 1.25 ratio, heading tracking -0.02em | `type.*` |
| Spacing | comfortable: 4, 8, 16, 24, 32, 48px (`--space-xs` to `--space-2xl`); sections use 64px and more | `density` |

## Banned

- More than one typeface for reading text.
- More than one accent colour. The accent is never a background for a whole section.
- Card grids: rows of same-size boxes for features, plans, testimonials or use
  cases. Use ruled lists, a table, or prose. A grid is fine for real pictures.
- A hero with two buttons. The hero has one action; any second path is a text
  link further down the page.
- Shadows on elements at rest. Gradients. Glows. Glass blur.
- Tinted icon tiles beside headings or stats; icons that only decorate.
- Centred paragraphs. Text aligns flush left to the grid.
- Badges or pills that repeat what the text already says.
- A fake browser window with three dots around a screenshot.
- Filler copy: "Unlock", "Seamless", "Supercharge", "Welcome back!".
