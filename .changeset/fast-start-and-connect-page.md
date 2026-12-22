### New Features

#### Connections
- **One connect page** - Search saved connections, databases running on this computer and every supported engine from one field. Paste a connection string and it offers to connect. Enter opens the highlighted row, `Mod+E` edits it.
- **Rejected passwords** - A saved connection that fails opens in its own form with the cursor in the password.

### Changes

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
- **Error messages** - The last connection error goes away when the next attempt starts.
