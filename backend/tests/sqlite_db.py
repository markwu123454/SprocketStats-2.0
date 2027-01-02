"""Run a ``db`` function's real SQL against an in-memory SQLite database.

For queries whose rules live in the SQL itself, where faking the ``db`` function
would test nothing. Only good for SQL both databases understand; the one
Postgres-only expression in use (``now() - interval 'N minutes'``) is translated.
"""

import re
import sqlite3
from contextlib import asynccontextmanager


class SqliteConn:
    """The slice of asyncpg's connection these queries use."""

    def __init__(self, schema: str):
        self.raw = sqlite3.connect(":memory:", check_same_thread=False)  # TestClient runs endpoints on its own thread
        self.raw.row_factory = sqlite3.Row
        self.raw.executescript(schema)

    def _run(self, sql: str, args: tuple) -> list[dict]:
        sql = re.sub(r"now\(\) - interval '(\d+) minutes'", r"datetime('now', '-\1 minutes')", sql)
        rows = self.raw.execute(sql, {str(i): a for i, a in enumerate(args, 1)}).fetchall()
        return [dict(r) for r in rows]

    async def fetch(self, sql: str, *args) -> list[dict]:
        return self._run(sql, args)

    async def fetchrow(self, sql: str, *args) -> dict | None:
        return next(iter(self._run(sql, args)), None)

    async def fetchval(self, sql: str, *args):
        row = await self.fetchrow(sql, *args)
        return None if row is None else next(iter(row.values()))

    def connection(self):
        """A stand-in for ``db_connection`` that hands out this connection."""
        @asynccontextmanager
        async def db_connection(_name):
            yield self
        return db_connection
