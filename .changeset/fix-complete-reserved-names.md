### Bug Fixes

#### SQL Editor
- **Suggested names that are reserved words** - Accepting a table or column named after a reserved word now quotes it. On Postgres, picking the table `user` wrote `SELECT * FROM user`, which returns the current role instead of the table.
