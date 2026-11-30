# The style file and the UI loop

Apps built from one template look alike unless each one gets its own taste on
purpose. This is how. Every UI change (a page, a section, a component, the
landing site) follows it. There is no switch: it is on for every project.

## 1. The style file: `docs/style.md`

One page per project. It holds:

- **Three references from outside the web**: print, signage, objects, packaging,
  book covers, posters. Pick them on fontsinuse.com, are.na or siteinspire.com
  (a site there is fine when you describe the print or object thinking behind
  it), or from the customer's own brand material. For each one, five lines in
  words: how it handles **space**, **type** and **contrast**.
- **The choices** the references point to: one typeface, one accent colour,
  the neutrals.
- **Token values**: font, colours, radius, shadow, spacing, type scale. Each one
  maps to a `web/src/design/design.json` path.
- **The banned list.** Always: one typeface, one accent, no card grids, no hero
  with two buttons. Add whatever the three references imply (for example, "no
  shadows" when every reference is flat print).

`docs/style.md` is the reasoning. `design.json` is the machine copy that the
app and the landing site read. They must agree; when they do not, the style
file wins and you fix design.json with `deno task design set <path> <value>`.
"One typeface" means `fonts.heading` and `fonts.body` are the same family;
`fonts.mono` is only for code and IDs. "One accent" means `colors.accent`
equals `colors.primary` unless the style file says why it does not.

### When the project has no style file of its own

The file is missing (a project created before this convention) or its first
line is `<!-- style-file: template-default -->` (the template default). Then
write the project's own style file **before the first UI change**:

1. **Read the brand.** `design.json` (a seeded or picked look is the
   customer's choice; keep its colours and fonts unless they break a banned
   rule), `brand.json` / the project's brand config, the workspace brand kit,
   any logo, attached look references, and the customer's live site if they
   have one (fetch it and read its colours and type).
2. **Pick three references** that fit the brand and the product's audience.
   Name each one precisely (maker, object, year) so another person can look it
   up. Never invent a reference.
3. **Write the file** in the shape of the template default. Remove the
   `template-default` marker line. Write a `Source of the look:` line that
   names what you read in step 1.
4. **Apply it**: set every token in design.json, run `deno task design check`.
5. **Ask at most one light question**, only when it would change the result,
   for example "Is there a brand or a place whose look you love?" Never wait
   for the answer. Build with your choice; when an answer comes, update the
   style file and design.json.

## 2. Parts: take them from the libraries, then re-skin them

For a button, input, card, nav or dialog (or any part you are about to build):

1. **Take the part from a library everyone uses**: shadcn/ui
   (ui.shadcn.com, or its Svelte port shadcn-svelte.com), and beui.dev or
   rareui.com where they have a better part. Take the structure, the states
   (hover, focus, active, disabled, loading, error) and the accessibility
   (roles, labels, focus trap, Escape to close). The template already ships
   most of them as `app.css` classes (`.btn`, `.input`, `.card`, ...); start
   there.
2. **Port it to this stack.** Plain Svelte 5 plus `app.css` classes. Never
   install React, Tailwind or a component package; the stack is fixed
   (`stack-and-conformance.md`).
3. **Replace every default token before you place the part.** Font, colour,
   radius, shadow and spacing all come from the style file through the
   design tokens (`var(--font-heading)`, `var(--color-primary)`,
   `var(--radius-control)`, `var(--space-md)`, ...). A library's default
   value left in place (a zinc gray, a `rounded-md`, a `shadow-sm`, Inter) is
   a bug.

## 3. The loop: words, build, screenshot, de-default

1. **Write the layout spec in words first.** Two to six sentences: what the
   visitor sees first, the reading order, the one primary action, what is
   quiet, how it collapses at 390px. Put it in your plan or the commit
   message.
2. **Build it** from the re-skinned parts.
3. **Screenshot it** in a real browser at 1280px and 390px wide (light and
   dark for the app). In a Chipp sandbox use the browser and screenshot tools
   the sandbox gives you (the preview screenshot tool, or Playwright and
   Chromium); see `verification.md`. Landing pages: a production build of
   `/`, not the dev server.
4. **List five things in the screenshot that a default shadcn page also
   has.** Fix each one. Screenshot again. Repeat until you cannot name five.
   Common ones:
   - a grid of same-size cards where a list, a table or prose reads better;
   - a hero with a headline, a subline and two buttons side by side;
   - a tinted icon tile next to every heading or stat;
   - everything at one weight, so nothing is clearly first;
   - centred text and the same padding everywhere, with no real grid;
   - gray borders and soft shadows on every box;
   - more than one accent, or the accent used as decoration;
   - Inter or the system font, zinc grays, an 8px radius: the library defaults;
   - filler copy ("Get started", "Unlock the power of", "Seamless");
   - badges or stat tiles that repeat what the text says;
   - a gradient, a glow or a glass blur where content should carry the page.
5. **Check the banned list** in the style file against the final screenshot.
6. **Report** the last screenshot pair and the final list (empty).

When the same default keeps coming back on every screen, fix it once in a
token or an `app.css` class, not in each page.
