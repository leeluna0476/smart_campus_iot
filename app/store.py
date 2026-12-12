"""SQLite storage. The MQTT consumer and the API share one event-loop connection."""

import json
import sqlite3
from itertools import groupby
from pathlib import Path

from energy import DailyEnergy, energy_day_start
from telemetry import Reading


class Store:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(path)
        self.db.row_factory = sqlite3.Row
        self.daily_energy: dict[str, DailyEnergy] = {}
        self.energy_revision = 0
        self.db.executescript("""
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            CREATE TABLE IF NOT EXISTS readings (
                device_id TEXT NOT NULL,
                seq INTEGER NOT NULL,
                ts INTEGER NOT NULL,
                received_at INTEGER NOT NULL,
                data TEXT NOT NULL,
                unit TEXT NOT NULL,
                PRIMARY KEY (device_id, seq)
            ) WITHOUT ROWID;
            CREATE INDEX IF NOT EXISTS readings_by_time ON readings(device_id, received_at);
            CREATE TABLE IF NOT EXISTS alerts (
                alert_id TEXT PRIMARY KEY,
                type TEXT NOT NULL,
                device_id TEXT NOT NULL,
                room TEXT NOT NULL,
                started_at INTEGER NOT NULL,
                created_at INTEGER NOT NULL,
                message TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS alerts_by_time ON alerts(created_at);
            CREATE TABLE IF NOT EXISTS episodes (
                device_id TEXT PRIMARY KEY,
                condition_since INTEGER NOT NULL,
                alerted INTEGER NOT NULL,
                ended_at INTEGER
            );
            CREATE TABLE IF NOT EXISTS command_history (
                cmd_id TEXT PRIMARY KEY,
                device_id TEXT NOT NULL,
                action TEXT NOT NULL,
                request_key TEXT,
                finished_at INTEGER NOT NULL,
                response TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS commands_by_key ON command_history(request_key, finished_at);
        """)

    def insert_reading(self, device_id: str, reading: Reading, received_at: int) -> bool:
        result = self.db.execute(
            "INSERT INTO readings VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(device_id, seq) DO NOTHING",
            (device_id, reading.seq, reading.ts, received_at, json.dumps(reading.data), json.dumps(reading.unit)),
        )
        if result.rowcount != 1:
            return False
        daily = self.daily_energy.get(device_id)
        if daily and (received_at < daily.start or (daily.latest and received_at <= daily.latest[0])):
            del self.daily_energy[device_id]
        return True

    @staticmethod
    def reading_row(row, with_unit=False):
        item = dict(row)
        unit = item.pop("unit")
        item["data"] = json.loads(item["data"])
        if with_unit:
            item["unit"] = json.loads(unit)
        return item

    def readings(self, device_id, start, end, limit, after):
        clauses, args = ["device_id = ?", "seq > ?"], [device_id, after]
        if start is not None:
            clauses.append("received_at >= ?")
            args.append(start)
        if end is not None:
            clauses.append("received_at <= ?")
            args.append(end)
        where = " AND ".join(clauses)
        rows = self.db.execute(
            f"SELECT * FROM readings WHERE {where} ORDER BY seq LIMIT ?", (*args, limit + 1)
        ).fetchall()
        next_cursor = str(rows[limit - 1]["seq"]) if len(rows) > limit else None
        return {"items": [self.reading_row(row) for row in rows[:limit]], "next": next_cursor}

    def latest_readings(self, device_id, since, limit, *, include_previous=False):
        rows = self.db.execute(
            """SELECT * FROM readings WHERE device_id = ? AND received_at >= ?
               ORDER BY received_at DESC, seq DESC LIMIT ?""",
            (device_id, since, limit),
        ).fetchall()
        if not rows:
            last = self.latest_reading(device_id)
            return [last] if last else []
        items = [self.reading_row(row, with_unit=True) for row in reversed(rows)]
        if include_previous and len(rows) < limit:
            previous = self.db.execute(
                """SELECT * FROM readings WHERE device_id = ? AND received_at < ?
                   ORDER BY received_at DESC, seq DESC LIMIT 1""", (device_id, since)
            ).fetchone()
            if previous:
                items.insert(0, self.reading_row(previous, with_unit=True))
        return items

    def latest_reading(self, device_id):
        row = self.db.execute(
            "SELECT * FROM readings WHERE device_id = ? ORDER BY received_at DESC, seq DESC LIMIT 1",
            (device_id,),
        ).fetchone()
        return self.reading_row(row, with_unit=True) if row else None

    def energy_usage(self, device_id, at):
        start = energy_day_start(at)
        daily = self.daily_energy.get(device_id)
        if daily is None or daily.start != start or (daily.latest and daily.latest[0] > at):
            previous = self.db.execute(
                """SELECT received_at, json_extract(data, '$.energy') FROM readings
                   WHERE device_id = ? AND received_at < ?
                   ORDER BY received_at DESC, seq DESC LIMIT 1""", (device_id, start),
            ).fetchone()
            daily = DailyEnergy(start, previous)
            self.daily_energy[device_id] = daily

        since = max(start, daily.latest[0] + 1) if daily.latest else start
        rows = self.db.execute(
            """SELECT received_at, json_extract(data, '$.energy') FROM readings
               WHERE device_id = ? AND received_at BETWEEN ? AND ?
               ORDER BY received_at, seq DESC""", (device_id, since, at),
        )
        # Match latest_reading when more than one sample shares a receive time.
        for _, group in groupby(rows, key=lambda row: row[0]):
            daily.add(next(group))

        self.energy_revision += 1
        return {"day_start": start, "hourly_wh": daily.hourly_wh.copy(), "revision": self.energy_revision}

    def alerts(self, start=None, end=None, latest_limit=None):
        clauses, args = ["1"], []
        if start is not None:
            clauses.append("created_at >= ?")
            args.append(start)
        if end is not None:
            clauses.append("created_at <= ?")
            args.append(end)
        where = " AND ".join(clauses)
        if latest_limit is not None:
            rows = self.db.execute(
                f"SELECT * FROM alerts WHERE {where} ORDER BY created_at DESC, rowid DESC LIMIT ?",
                (*args, latest_limit),
            )
        else:
            rows = self.db.execute(f"SELECT * FROM alerts WHERE {where} ORDER BY created_at, rowid", args)
        return [dict(row) for row in rows]

    def save_alert(self, alert):
        self.db.execute(
            """INSERT INTO alerts VALUES (:alert_id, :type, :device_id, :room,
                                           :started_at, :created_at, :message)""", alert
        )

    def load_episodes(self):
        return self.db.execute("SELECT * FROM episodes").fetchall()

    def save_episode(self, device_id, since, alerted, ended_at):
        self.db.execute("INSERT OR REPLACE INTO episodes VALUES (?, ?, ?, ?)", (device_id, since, alerted, ended_at))

    def command_result(self, key, now):
        row = self.db.execute(
            """SELECT response FROM command_history WHERE request_key = ? AND finished_at > ?
               ORDER BY finished_at DESC LIMIT 1""", (key, now - 600_000)
        ).fetchone()
        return json.loads(row["response"]) if row else None

    def save_command_result(self, device_id, action, key, now, result):
        with self.db:
            self.db.execute("INSERT INTO command_history VALUES (?, ?, ?, ?, ?, ?)",
                            (result["cmd_id"], device_id, action, key, now, json.dumps(result)))
