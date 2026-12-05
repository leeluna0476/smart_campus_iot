"""MQTT 메시지에서 기기 주소와 검증된 측정값을 읽는다."""

import json
import math
import time
from dataclasses import dataclass

RANGES = {
    "temperature": (-40, 85),
    "humidity": (0, 100),
    "co2": (0, 10000),
    "count": (0, 1000),
    "capacity": (0, 1000),
    "power": (0, 20000),
    "energy": (0, math.inf),
}
MEASUREMENTS = {
    "env": ("temperature", "humidity"),
    "co2": ("co2",),
    "occupancy": ("count", "capacity"),
    "power": ("power", "energy"),
    "vent": ("power",),
    "door": (),
    "imu": (),
}
STATES = {"door": ("open", "closed"), "vent": ("on", "off")}
IMU_FIELDS = ("ax", "ay", "az", "gx", "gy", "gz")
SQLITE_MAX_INT = 2**63 - 1
SQLITE_MIN_INT = -(2**63)


def now_ms() -> int:
    return time.time_ns() // 1_000_000


@dataclass(frozen=True)
class Address:
    room: str
    kind: str
    device_id: str
    channel: str

    @classmethod
    def parse(cls, prefix: str, topic: str):
        if not topic.startswith(prefix + "/"):
            return None
        parts = topic.removeprefix(prefix + "/").split("/")
        if len(parts) not in (3, 4) or not all(parts):
            return None
        room, kind, device_id = parts[:3]
        channel = parts[3] if len(parts) == 4 else "reading"
        if kind not in MEASUREMENTS or channel not in ("reading", "status", "ack"):
            return None
        return cls(room, kind, device_id, channel)


def decode(payload: bytes) -> dict:
    value = json.loads(payload.decode("utf-8"))
    if not isinstance(value, dict):
        raise ValueError("MQTT payload must be an object")
    return value


def number(value, low, high):
    return type(value) in (int, float) and low <= value <= high and -math.inf < value < math.inf


def valid_data(kind: str, data: dict) -> bool:
    for field in MEASUREMENTS[kind]:
        if not number(data.get(field), *RANGES[field]):
            return False
    if kind in STATES:
        return data.get("state") in STATES[kind]
    if kind == "imu":
        samples = data.get("samples")
        fields = data.get("fields")
        if (not number(data.get("hz"), 0, math.inf) or data["hz"] == 0
                or not isinstance(fields, list) or len(fields) != 6
                or any(field not in IMU_FIELDS for field in fields) or len(set(fields)) != 6
                or not isinstance(samples, list) or not samples):
            return False
        bounds = (16, 16, 16, 2000, 2000, 2000)
        return all(
            isinstance(sample, list) and len(sample) == 6
            and all(number(value, -bound, bound) for value, bound in zip(sample, bounds))
            for sample in samples
        )
    return True


@dataclass(frozen=True)
class Reading:
    seq: int
    ts: int
    data: dict
    unit: dict
    room: str

    @classmethod
    def parse(cls, address: Address, payload: bytes):
        msg = decode(payload)
        seq, ts, data = msg.get("seq"), msg.get("ts"), msg.get("data")
        room = msg.get("room", address.room)
        if (msg.get("device_id") != address.device_id or msg.get("type", address.kind) != address.kind
                or type(seq) is not int or not 0 <= seq <= SQLITE_MAX_INT
                or type(ts) is not int or not SQLITE_MIN_INT <= ts <= SQLITE_MAX_INT
                or not isinstance(room, str) or room.casefold() != address.room.casefold()
                or not isinstance(data, dict) or not valid_data(address.kind, data)):
            raise ValueError("Invalid reading")
        units = msg.get("unit", {})
        units = {key: value for key, value in units.items() if isinstance(value, str)} if isinstance(units, dict) else {}
        # Reject NaN/Infinity and invalid Unicode anywhere in a preserved payload.
        json.dumps((data, units), ensure_ascii=False, allow_nan=False).encode("utf-8")
        return cls(seq, ts, data, units, room)
