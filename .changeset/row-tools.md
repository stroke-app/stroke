### New Features

#### Data Table
- **Referenced by** - Right-click a cell to see every table whose foreign key points at that row, and open the rows that do. The row panel lists the same tables.
- **Row details** - The row panel shows each name beside its value, follows the arrow keys, and opens and closes with Alt+I. The braces button in it shows the row as JSON.
- **Pinned columns stay pinned** - Pins are kept for each table and are still there after a restart.

### Changes

#### Data Table
- The cell menu says **Row details**, **Expand value** and **Row as JSON**. The keys are the same as before.
- Closing the row panel keeps the cursor and the checked rows.

### Bug Fixes

#### Data Table
- Option+J, Option+F, Option+E and Option+D work on a Mac, where Option types another character.
- Clicking into a field of the row panel and out again no longer saves it. Text with line breaks lost them that way.
- A column pinned in one table is no longer pinned in the next one that has a column of the same name.
- Escape in a field of the row panel takes back what was typed.
