# Issue #128 — Move household settings to a top-right gear icon

[GitHub issue #128](https://github.com/satwikhebbar/kipp/issues/128) asks for a gear in the top-right of the meal-plan screen, an accessible name and the existing settings behavior, while keeping Change plan visible without horizontal scrolling on narrow screens and keeping the header usable on wider screens.

## Current behavior

`src/meal-planning/mini-app/client.ts` builds the plan card in `shell()`. Its header has an eyebrow followed by `.head-main`, containing the week title and `.head-action` with the text button `.settings-open` and the fixed-width Change plan button. The two actions compete with the non-wrapping title. The state script subsequently replaces part of the title with a week picker when history exists and substitutes a read-only indicator for Change plan in historical or generating states. The settings button calls `loadSettings()`, which handles the existing settings view and its return flow. Settings-only launches render that view directly.

## Design

1. Put the settings button in a dedicated top header row opposite the eyebrow, at the card's upper right; keep the title and Change plan together in the lower row. Use an inline, decorative gear SVG inside a native `type="button"` with `aria-label="Household settings"`, preserving `.settings-open` and its existing `loadSettings()` handler. Give it a visible focus indicator and at least a 44-by-44-pixel target. Do not change the settings form, session scope, or navigation logic.
2. Adjust header layout and responsive styles so the top row and title/action row fit the card at narrow widths (including 320px viewport) and wider widths. Allow the title/week picker to shrink or wrap where needed, without clipping either action; retain Change plan's full label and touch target. Remove obsolete settings-button wrapping rules. Scope new row styles to the plan header so the separate settings header remains usable.
3. Preserve the `.head-action` container expected by the state script, including its read-only indicator and hidden Change plan behavior. Verify current, history/week-picker, and generating-with-current-plan states; the gear continues to open settings from each rendered plan and returning restores the relevant plan state. The first-plan generating empty state and settings-only launch retain their existing behavior.

## Implementation and verification

One implementation iteration covers the header and focused regression coverage.

- Extend the Mini App DOM tests in `src/__tests__/mini-app-routes.test.ts` to assert an icon-only native settings button with the accessible name, its placement in the top header row, and activation opening the existing settings form. Check Change plan still opens its feedback sheet. Cover a historical/read-only plan and the week picker, and retain settings-only launch coverage. Update any shell assertions that depended on visible button text.
- Use a real browser or local Mini App fixture to inspect 320px, 360px and a wider viewport, including the week picker and read-only indicator. Confirm no horizontal scrolling or clipped/overlapping controls, visible keyboard focus, and working settings and Change plan controls. DOM-only tests cannot establish layout geometry.
- Run the focused Mini App tests, `pnpm check`, and `pnpm test:integration`; report any unavailable browser or environment-dependent validation explicitly.
