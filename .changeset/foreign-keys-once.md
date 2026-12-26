### Bug Fixes

#### Data Table
- On TiDB, following a foreign key opens the row with one filter. It added the same filter several times, once for every table with a key of that name.
- On SQL Server, a table no longer shows primary key columns from a table in another schema whose key has the same name.
