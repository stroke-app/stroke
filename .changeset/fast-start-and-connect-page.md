### New Features

#### Connections
- **New connect page** - One card with your last connections under a single field. Type to search saved connections, local databases and every engine, or paste a connection string. Docker, this machine and the hosting providers each have a tab, and New connection lists every engine. The window opens on this page when nothing is connected, in place of the old start screen.
- **Connect page backdrop** - Light in the theme's accent with a grid of dots, on Windows and Linux as well as macOS. The dots and the edge of the card light up near the pointer, unless Motion is set to Reduced.
- **Connect page shortcuts** - Ctrl+1 to Ctrl+4 (Cmd on macOS) switch between Connections, Docker, This machine and Providers. The last one used is open the next time.
- **Provider and engine cards** - A grid of cards. The highlighted one has its border in the provider's own colour with a thin smoke around it, which stays still when Motion is set to Reduced.
- **First-run tour** - Redrawn as the connect page's own card. The last step opens the page of the database you pick.
- **Hosting providers** - Each one lists your databases on one page, and a click connects. The tile says which database the provider runs, with a green dot once you are signed in. Long lists can be searched.
- **New connection form** - The same card, with the address and name first. SSL, tunnel, read-only, parameters and colour are under More options, which lists the ones that are on.
- **Connection errors** - Shown under the form, with the cursor in the field to change and the driver's message under Details. Test shows its result there too.
- **Rejected passwords** - A saved connection that fails opens in its own form with the cursor in the password.

### Changes

#### Interface
- **Workspaces** - The switcher, the list of workspaces and the dialog for a new one are redrawn to match the connect page.
- **Settings and theme buttons** - Shown once at the bottom of the window. They appeared twice while the connect page was open, or with the sidebar on the right.
- **Notifications** - The icon, the title and the close button line up, the close button is always shown, and a button sits under a message that is too long for it. "Clear all" no longer pushes the cards when it appears.
- **Up to date** - The message after a check for updates has a button to star Stroke on GitHub.
- **Connection menu in the status bar** - Lists the connections of one workspace, most recent first, with the workspaces above the list to switch. It used to list every connection of every workspace.
- **Empty databases** - The sidebar says the database is empty and offers New table. A button with a refresh icon there looked like loading that never ended. Tables that take longer than 12 seconds get a Try again button.
- **Status bar** - Table controls are hidden while the connect page covers the table.
- **Light themes** - Database icons are darker, so thin ones like Postgres and MySQL are easier to see.

#### Performance
- **Launch** - The first screen loads as one file instead of about 160, and only the language in use is loaded.
- **Launch on Linux without a keyring** - The window no longer waits 1.5 seconds for a keychain that is not there.
- **Cloudflare D1** - The connection to Cloudflare and the sign-in token are prepared when the connect page opens, not after you pick a database.
- **Scrolling** - The row indicator shown during a fast scroll is drawn once and reused, and its marks are rebuilt only when they change.

### Bug Fixes

#### Data
- **64-bit integers** - Cassandra, ScyllaDB, Elasticsearch, OpenSearch, CouchDB, Neo4j, DynamoDB, InfluxDB and libSQL no longer round whole numbers past 2^53. Saving one field of a document used to write every rounded number back.
- **Cassandra console** - Dates, times, decimals, varints, durations and counters print as values.
- **Byte order marks** - A cell that starts with one keeps it.

#### Interface
- **Glass themes** - Rows no longer smear over each other while a table scrolls.
- **Flicker with Reduce motion on** - Highlights, hovers, colours and sizes change in the same frame as the click or the pointer. With Reduce motion on, every one of them was drawn once with its old value first, in the whole app.

#### Connections
- **Provider lists** - Refreshing keeps every row where it is and adds new databases at the end. Only one row is highlighted at a time.
- **Linux without a keyring** - Passwords and sign-ins are kept after a restart, in a file only the current user can read, and move to the keychain once there is one.
- **Same connection listed twice** - A file opened in Stroke and Stroke Nightly at the same time was saved by both. Exact copies become one row, with their history and editor tabs kept. Files show their folder, so two files with one name can be told apart.
- **Tab on the connect page** - Walks the rows and then the buttons. On macOS it did nothing.
- **Escape and Back** - Go back from a connection form to the list, and ask before dropping unsaved changes.
- **Cloudflare D1 with an API token** - The account, database and token fields have a Connect button. There was no way to use them before.
- **Table list on connect** - The rows no longer jump just after they appear, and the search field no longer moves when the schema picker arrives.
- **Account button on macOS** - Sits the same distance from the top and the right of the window at every zoom.
- **Servers without SSL** - The error offers to turn SSL off. It used to say to turn it on.
- **Error messages** - The last connection error goes away when the next attempt starts.
