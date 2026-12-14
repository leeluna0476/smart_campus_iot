"""MQTT ingestion, device state, live events and ventilation commands."""

import asyncio
import hashlib
import json
import logging
import os
from dataclasses import dataclass
from uuid import uuid4

import paho.mqtt.client as mqtt

from alerts import Alerts
from telemetry import Address, Reading, decode, now_ms

log = logging.getLogger(__name__)
ACK_WAIT_SECONDS = 12
VENT_STALE_MS = 90_000


@dataclass
class Device:
    device_id: str
    kind: str
    room: str
    online_since: int
    announced: str | None = None
    connection: str | None = None
    last_seen: int | None = None
    state: str | None = None

    def status(self, at):
        if self.connection == "offline":
            return "offline"
        if self.kind != "door":
            threshold = VENT_STALE_MS if self.kind == "vent" else 30_000
            if at - max(self.last_seen or self.online_since, self.online_since) > threshold:
                return "stale"
        return "online"

    def summary(self, at):
        return {
            "device_id": self.device_id,
            "type": self.kind,
            "room": self.room,
            "status": self.status(at),
            "last_seen": self.last_seen,
        }


@dataclass
class Command:
    device_id: str
    action: str
    sent_at: int
    ack: asyncio.Future
    state_confirmed: bool = False


class Monitor:
    def __init__(self, store, student_id):
        self.store = store
        self.alerts = Alerts(store)
        self.student_id = student_id
        self.prefix = "inu/s" + hashlib.sha256(student_id.encode()).hexdigest()[:4]
        self.devices = {}
        self.commands = {}
        self.inflight_keys = {}
        self.streams = {}
        self.inbox = asyncio.Queue()
        self.invalid_messages = 0
        self.ready = False
        self.loop = asyncio.get_running_loop()
        self.mqtt = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, protocol=mqtt.MQTTv311)
        if username := os.getenv("MQTT_USER"):
            self.mqtt.username_pw_set(username, os.getenv("MQTT_PW"))
        self.mqtt.on_connect = self.on_connect
        self.mqtt.on_subscribe = self.on_subscribe
        self.mqtt.on_disconnect = self.on_disconnect
        self.mqtt.on_message = self.on_message

    def start(self):
        self.consumer = asyncio.create_task(self.consume())
        self.mqtt.connect_async(os.getenv("MQTT_HOST", "mosquitto"), int(os.getenv("MQTT_PORT", "1883")))
        self.mqtt.loop_start()

    async def stop(self):
        self.mqtt.disconnect()
        self.mqtt.loop_stop()
        await asyncio.sleep(0)
        self.inbox.put_nowait(None)
        await self.consumer
        for task in tuple(self.inflight_keys.values()):
            task.cancel()
        await asyncio.gather(*self.inflight_keys.values(), return_exceptions=True)

    def on_connect(self, client, userdata, flags, reason, properties):
        if reason.is_failure:
            log.warning("MQTT connection refused: %s", reason)
            return
        client.subscribe([
            (f"{self.prefix}/+/+/+", 1),
            (f"{self.prefix}/+/+/+/status", 1),
            (f"{self.prefix}/+/vent/+/ack", 1),
        ])

    def on_message(self, client, userdata, message):
        self.loop.call_soon_threadsafe(self.inbox.put_nowait, (message.topic, message.payload, now_ms()))

    def on_subscribe(self, client, userdata, mid, reasons, properties):
        self.loop.call_soon_threadsafe(self.set_ready, bool(reasons) and not any(reason.is_failure for reason in reasons))

    def on_disconnect(self, client, userdata, flags, reason, properties):
        self.loop.call_soon_threadsafe(self.set_ready, False)

    def set_ready(self, ready):
        self.ready = ready

    async def consume(self):
        while True:
            batch = []
            try:
                batch.append(await asyncio.wait_for(self.inbox.get(), timeout=0.5))
                await asyncio.sleep(0.05)
            except TimeoutError:
                pass
            while len(batch) < 1024 and not self.inbox.empty():
                batch.append(self.inbox.get_nowait())
            self.ingest(batch, now_ms(), caught_up=self.inbox.empty())
            if None in batch:
                return

    def ingest(self, batch, at, *, caught_up=True):
        events = []
        with self.store.db:
            for item in batch:
                if item is not None:
                    self.handle(*item, events)
            if caught_up:
                for device_id in tuple(self.alerts.pending_doors):
                    if alert := self.alerts.check_door(self.devices[device_id], at):
                        events.append(("alert", alert))
        for name, payload in events:
            self.publish_event(name, payload)
        if caught_up:
            for device in self.devices.values():
                status = device.status(at)
                if status != device.announced:
                    device.announced = status
                    self.publish_event("status", device.summary(at))

    def discover(self, address, at, room):
        device = self.devices.get(address.device_id)
        if device is None:
            device = Device(address.device_id, address.kind, room, at)
            if latest := self.store.latest_reading(address.device_id):
                device.last_seen = latest["received_at"]
                device.state = latest["data"].get("state")
            self.devices[address.device_id] = device
            self.alerts.restored_device(device)
        return device

    def handle(self, topic, payload, at, events):
        address = Address.parse(self.prefix, topic)
        if not address:
            return
        if address.channel == "status":
            if payload not in (b"online", b"offline"):
                return
            device = self.discover(address, at, address.room)
            connection = payload.decode()
            if connection == "online" and device.connection == "offline":
                device.online_since = at
            device.connection = connection
            device.room = address.room
            return
        if address.channel == "ack":
            self.handle_ack(address, payload)
            return

        try:
            reading = Reading.parse(address, payload)
        except (ValueError, RecursionError):
            self.invalid_messages += 1
            return
        device = self.discover(address, at, reading.room)
        device.room = reading.room
        device.last_seen = at
        if device.kind == "vent":
            device.state = reading.data["state"]
            self.confirm_command(device, reading.data, at)
        if not self.store.insert_reading(address.device_id, reading, at):
            return
        events.append(("reading", {
            "device_id": device.device_id, "seq": reading.seq, "ts": reading.ts, "data": reading.data,
            "received_at": at, "unit": reading.unit, "room": device.room, "type": device.kind,
        }))
        if alert := self.alerts.reading(device, reading.data, at):
            events.append(("alert", alert))

    def publish_event(self, name, payload):
        if name == "reading" and payload["type"] == "power" and any(self.streams.values()):
            payload = {**payload, "energy_usage": self.store.energy_usage(payload["device_id"], now_ms())}
        for queue, dashboard in tuple(self.streams.items()):
            if not dashboard:
                if name == "reading":
                    if payload["type"] == "imu":
                        continue
                    event_payload = {key: payload[key] for key in ("device_id", "seq", "ts", "data")}
                elif name == "status":
                    event_payload = {key: payload[key] for key in ("device_id", "status")}
                else:
                    event_payload = payload
            else:
                event_payload = payload
            try:
                queue.put_nowait((name, event_payload))
            except asyncio.QueueFull:
                # Disconnect slow clients so they can reload history and resume real-time data.
                self.streams.pop(queue, None)
                while not queue.empty():
                    queue.get_nowait()
                queue.put_nowait(None)

    def handle_ack(self, address, payload):
        try:
            msg = decode(payload)
        except (ValueError, RecursionError):
            return
        cmd_id = msg.get("cmd_id")
        command = self.commands.get(cmd_id) if isinstance(cmd_id, str) else None
        if (command and not command.ack.done() and command.device_id == address.device_id
                and msg.get("device_id") == address.device_id
                and msg.get("state") in ("on", "off") and msg.get("result") in ("ok", "rejected")):
            command.ack.set_result(("acked" if msg["result"] == "ok" else "failed", msg["state"]))

    def confirm_command(self, device, data, at):
        cmd_id = data.get("last_cmd")
        if isinstance(cmd_id, str):
            command = self.commands.get(cmd_id)
        else:
            waiting = [cmd for cmd in self.commands.values() if cmd.device_id == device.device_id]
            command = waiting[0] if len(waiting) == 1 else None
        if command and command.device_id == device.device_id and command.action == device.state and at >= command.sent_at:
            command.state_confirmed = True

    async def send_command(self, device, action, key):
        if key is None:
            return await self.record_command(device, action, key)
        if cached := self.store.command_result(key, now_ms()):
            return cached
        task = self.inflight_keys.get(key)
        if task is None:
            task = asyncio.create_task(self.remember_command(device, action, key))
            self.inflight_keys[key] = task
        return await asyncio.shield(task)

    async def remember_command(self, device, action, key):
        try:
            return await self.record_command(device, action, key)
        finally:
            self.inflight_keys.pop(key, None)

    async def record_command(self, device, action, key):
        result = await self.publish_command(device, action)
        self.store.save_command_result(device.device_id, action, key, now_ms(), result)
        return result

    async def publish_command(self, device, action):
        cmd_id = uuid4().hex
        command = Command(device.device_id, action, now_ms(), self.loop.create_future())
        self.commands[cmd_id] = command
        try:
            topic = f"{self.prefix}/{device.room}/vent/{device.device_id}/cmd"
            if not self.mqtt.is_connected():
                return {"cmd_id": cmd_id, "result": "failed", "state": device.state}
            receipt = self.mqtt.publish(topic, json.dumps({"cmd_id": cmd_id, "action": action}), qos=1)
            if receipt.rc != mqtt.MQTT_ERR_SUCCESS:
                return {"cmd_id": cmd_id, "result": "failed", "state": device.state}
            try:
                result, state = await asyncio.wait_for(command.ack, timeout=ACK_WAIT_SECONDS)
            except TimeoutError:
                result, state = ("state_confirmed", action) if command.state_confirmed else ("failed", device.state)
            return {"cmd_id": cmd_id, "result": result, "state": state}
        finally:
            self.commands.pop(cmd_id, None)
