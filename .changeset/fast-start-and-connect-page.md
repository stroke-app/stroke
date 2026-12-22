### New Features

#### Connections
- **New connect page** - One card with your last connections under a single field. Type to search saved connections, local databases and every engine, or paste a connection string. Docker, this machine and the hosting providers each have a tab, and New connection lists every engine.
- **New connection form** - The same card, with the address and name first. SSL, tunnel, read-only, parameters and colour are under More options, which lists the ones that are on.
- **Connection errors** - Shown under the form, with the cursor in the field to change and the driver's message under Details. Test shows its result there too.
- **Rejected passwords** - A saved connection that fails opens in its own form with the cursor in the password.

### Changes

#### Interface
- **Settings and theme buttons** - Shown once at the bottom of the window. They appeared twice while the connect page was open, or with the sidebar on the right.
- **Status bar** - Table controls are hidden while the connect page covers the table.

#### Performance
- **Launch** - The first screen loads as one file instead of about 160, and only the language in use is loaded.
- **Launch on Linux without a keyring** - The window no longer waits 1.5 seconds for a keychain that is not there.
- **Scrolling** - The row indicator shown during a fast scroll is drawn once and reused, and its marks are rebuilt only when they change.

### Bug Fixes

#### Data
- **64-bit integers** - Cassandra, ScyllaDB, Elasticsearch, OpenSearch, CouchDB, Neo4j, DynamoDB, InfluxDB and libSQL no longer round whole numbers past 2^53. Saving one field of a document used to write every rounded number back.
- **Cassandra console** - Dates, times, decimals, varints, durations and counters print as values.
- **Byte order marks** - A cell that starts with one keeps it.

#### Connections
- **Linux without a keyring** - Passwords and sign-ins are kept after a restart, in a file only the current user can read, and move to the keychain once there is one.
- **Escape** - Goes back from a connection form to the list, and asks before dropping unsaved changes.
- **Servers without SSL** - The error offers to turn SSL off. It used to say to turn it on.
- **Error messages** - The last connection error goes away when the next attempt starts.
