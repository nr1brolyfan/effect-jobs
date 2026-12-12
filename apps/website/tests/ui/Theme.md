# Playground theme and controls

The semantic theme lives in `apps/playground/src/ui/Theme.stylex.ts`. Import its named StyleX
variable groups from the `.stylex.js` specifier in source. All primitive styles
use `stylex.create` and `stylex.props`; the production build must transform them
and serve extracted CSS. There is no uncompiled runtime fallback.

`stateColors` is the single literal state palette for CSS variables and SVG
fills. `stateLabels` supplies readable state names. Badge always renders the
state name, including when children add supplementary content. The default
badge surface gives the lowest-contrast state (Pending) 5.90:1 contrast.

Button defaults to `type="button"` and the secondary variant, forwards its DOM
ref, and preserves native disabled behavior and other native button attributes.
Panel forwards a section ref and native section attributes. Both preserve
caller class names. Callers name icon-only buttons with `aria-label`.

Field preserves a supplied nonempty id or generates one with React `useId`.
It clones the child without replacing its ref, value, handlers or other props.
Native inputs, selects and textareas receive compiled control/focus styles;
custom controls must forward id to a labelable element and own their styles.
Explicit ids must be unique within the caller's document. Checkbox/radio inputs
retain native behavior. Coarse-pointer controls increase their touch size, and
text inputs use 16px text to avoid mobile focus zoom. Panels reduce padding at
600px. Buttons disable transitions under reduced motion.

`Icon` maps named controls to decorative Lucide icons. The enclosing button
provides the accessible name and handles keyboard activation.

## Focused verification

From the [prepared workspace](../../../../docs/ci.md), run:

```sh
bun run vp test run --project website-unit apps/website/tests/modernization/Theme.unit.ts
bun run vp test run --project website-browser apps/website/tests/modernization/Field.browser.tsx
```

`Theme.unit.ts` checks text and focus contrast on four dark surfaces.
`Field.browser.tsx` verifies generated and explicit ids, label associations,
native control props, icon mappings and keyboard activation in Chromium.
