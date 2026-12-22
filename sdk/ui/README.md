# The studio page

Preact, signals and plain CSS. `main.tsx` is the page the server sends, `client.ts` is the same page as a function for a site that brings its own connection.

- `state.ts` holds what is open. `api.ts` makes the calls, and fills in for older bridges.
- `grid.ts` draws rows without Preact. It moves a fixed set of elements while scrolling.
- `rows.ts` is one table's rows and the edits that aren't saved yet.
- `style.css` keeps everything under `.sk`, so a site's own styles and these don't meet.
- `icons.ts` is written by `scripts/icons.mjs`.

`node build.mjs --ui` packs it into `src/ui.ts`.
