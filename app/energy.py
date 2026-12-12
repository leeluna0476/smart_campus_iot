"""Hourly usage in Wh from cumulative meter readings, on the campus clock."""

from math import isfinite
from sys import float_info

HOUR_MS = 3_600_000
DAY_MS = 24 * HOUR_MS
KST_OFFSET_MS = 9 * HOUR_MS


def energy_day_start(at: int) -> int:
    return at - (at + KST_OFFSET_MS) % DAY_MS


class DailyEnergy:
    def __init__(self, start, previous):
        self.start = start
        self.latest = previous
        self.hourly_wh = [None] * 24

    def add(self, current):
        previous, self.latest = self.latest, current
        if previous is None:
            return
        before_at, before_wh = previous
        at, wh = current
        if (not isinstance(before_wh, (int, float)) or not isinstance(wh, (int, float))
                or not isfinite(before_wh) or not isfinite(wh)
                or wh < before_wh or at <= before_at):
            return  # A reset or missing baseline leaves this interval unmeasured.

        delta = wh - before_wh
        interval_start = max(before_at, self.start)
        while interval_start < at:
            hour = (interval_start - self.start) // HOUR_MS
            interval_end = min(at, self.start + (hour + 1) * HOUR_MS)
            share = delta * ((interval_end - interval_start) / (at - before_at))
            self.hourly_wh[hour] = min((self.hourly_wh[hour] or 0) + share, float_info.max)
            interval_start = interval_end
