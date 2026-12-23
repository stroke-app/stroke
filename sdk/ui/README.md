# The studio page

Preact, signals and plain CSS. `main.tsx` is the page the server sends, `client.ts` is the same page as a function for a site that brings its own connection.

- `state.ts` holds what is open. `api.ts` makes the calls, and fills in for older bridges.
- `grid.ts` draws rows without Preact. It moves a fixed set of elements while scrolling.
- `rows.ts` is one table's rows and the edits that aren't saved yet.
- `value.ts` is the box that opens on a cell.
- `reference.tsx` explains the database, and `samples.ts` writes the code in it. What it copies as Markdown comes from `src/markdown.ts`, which also writes the files for agents.
- `diagram.tsx` draws the tables, and `arrange.ts` decides where they go and how the lines run.
- `customize.tsx` is Settings, and `look.ts` turns two colors into all the others.
- `fonts/` has the typefaces, cut down by `scripts/fonts.sh`. They go into `src/fonts.ts`, apart from the page, so a site that sets its own doesn't load them.
- `style.css` keeps everything under `.sk`, so a site's own styles and these don't meet.
- `icons.ts` is written by `scripts/icons.mjs`.

`node build.mjs --ui` packs it into `src/ui.ts`.
