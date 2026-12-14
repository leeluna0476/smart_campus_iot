"""One alert per episode, including brief gaps in an abnormal condition."""

import math
from dataclasses import dataclass
from uuid import uuid4

POWER_OVERLOAD_WATTS = 600
CO2_ALERT_PPM = 2500


def check_condition(kind, data):
    if kind == "env" and data["temperature"] >= 30:
        return "overheat", f"Temperature {data['temperature']} °C"
    if kind == "co2" and data["co2"] >= CO2_ALERT_PPM:
        return "co2_high", f"CO₂ {data['co2']} ppm"
    if kind == "power" and data["power"] >= POWER_OVERLOAD_WATTS:
        return "overload", f"Power {data['power']} W"
    if kind == "occupancy" and data["count"] > data["capacity"]:
        return "over_capacity", f"Occupancy {data['count']} / {data['capacity']}"
    if kind == "imu" and any(math.hypot(*sample[:3]) >= 2.5 for sample in data["samples"]):
        return "fall", "Acceleration reached 2.5 g"
    return None


@dataclass
class Episode:
    condition_since: int
    alerted: bool = False
    ended_at: int | None = None


class Alerts:
    MERGE_MS = 60_000
    DOOR_MS = 120_000

    def __init__(self, store):
        self.store = store
        self.episodes = {
            row["device_id"]: Episode(row["condition_since"], bool(row["alerted"]), row["ended_at"])
            for row in store.load_episodes()
        }
        self.pending_doors = set()

    def save(self, device_id, episode):
        self.store.save_episode(device_id, episode.condition_since, episode.alerted, episode.ended_at)

    def emit(self, device, episode, condition, started_at, received_at):
        episode.alerted = True
        self.save(device.device_id, episode)
        kind, message = condition
        alert = {
            "alert_id": uuid4().hex,
            "type": kind,
            "device_id": device.device_id,
            "room": device.room,
            "started_at": started_at,
            "created_at": received_at,
            "message": message,
        }
        self.store.save_alert(alert)
        return alert

    def restored_device(self, device):
        episode = self.episodes.get(device.device_id)
        if device.kind == "door" and episode and not episode.alerted and episode.ended_at is None:
            self.pending_doors.add(device.device_id)

    def end(self, device_id, at):
        episode = self.episodes.get(device_id)
        if episode and episode.ended_at is None:
            episode.ended_at = at
            self.save(device_id, episode)

    def reading(self, device, data, at):
        device_id = device.device_id
        if device.kind == "vent":
            return None
        if device.kind == "door":
            # A closing message can arrive between the deadline and the next timer tick.
            alert = self.check_door(device, at)
            if data["state"] == "closed":
                self.end(device_id, at)
                self.pending_doors.discard(device_id)
                return alert
            episode = self.episodes.get(device_id)
            if episode is None or episode.ended_at is not None:
                # The new abnormal episode can only start after another 120 seconds.
                episode = Episode(at)
                self.episodes[device_id] = episode
                self.save(device_id, episode)
            if not episode.alerted:
                self.pending_doors.add(device_id)
            return alert

        condition = check_condition(device.kind, data)
        if condition is None:
            self.end(device_id, at)
            return None
        episode = self.episodes.get(device_id)
        if episode is None or (episode.ended_at is not None and at - episode.ended_at > self.MERGE_MS):
            episode = Episode(at)
            self.episodes[device_id] = episode
            return self.emit(device, episode, condition, at, at)
        if episode.ended_at is not None:
            episode.ended_at = None
            self.save(device_id, episode)
        return None

    def check_door(self, device, at):
        if device.device_id not in self.pending_doors:
            return None
        episode = self.episodes[device.device_id]
        deadline = episode.condition_since + self.DOOR_MS
        if at < deadline:
            return None
        self.pending_doors.discard(device.device_id)
        return self.emit(device, episode, ("door_open_long", "Door open for 120 seconds"), deadline, at)
