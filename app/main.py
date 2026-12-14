import asyncio
import hmac
import json
import os
import secrets
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Literal

import jwt
from fastapi import APIRouter, Depends, FastAPI, Header, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from alerts import CO2_ALERT_PPM, POWER_OVERLOAD_WATTS
from monitor import VENT_STALE_MS, Monitor
from store import Store
from telemetry import SQLITE_MAX_INT, SQLITE_MIN_INT, now_ms

TOKEN_SECONDS = 8 * 60 * 60


class DashboardFiles(StaticFiles):
    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        response.headers["Cache-Control"] = "no-cache"
        return response


@asynccontextmanager
async def lifespan(app: FastAPI):
    store = Store(Path(os.getenv("DB_PATH", "/data/campus.sqlite3")))
    monitor = Monitor(store, os.environ["STUDENT_ID"])
    app.state.monitor = monitor
    app.state.jwt_secret = os.getenv("JWT_SECRET") or secrets.token_urlsafe(32)
    app.state.accounts = {
        "viewer": os.getenv("VIEWER_PW", "viewer-pass"),
        "manager": os.getenv("MANAGER_PW", "manager-pass"),
    }
    monitor.start()
    try:
        yield
    finally:
        try:
            await monitor.stop()
        finally:
            store.db.close()


app = FastAPI(title="Smart Campus IoT", lifespan=lifespan)
api = APIRouter(prefix="/api/v1")
bearer = HTTPBearer(auto_error=False)


class Login(BaseModel):
    username: str
    password: str


class CommandRequest(BaseModel):
    action: Literal["on", "off"]


def claims(request: Request, token: str | None) -> dict:
    if token:
        try:
            data = jwt.decode(token, request.app.state.jwt_secret, algorithms=["HS256"],
                              options={"require": ["exp", "sub", "role"]})
            if data["role"] in ("viewer", "manager") and data["sub"] == data["role"]:
                return data
        except jwt.InvalidTokenError:
            pass
    raise HTTPException(401, "Invalid or missing token", headers={"WWW-Authenticate": "Bearer"})


async def user(request: Request, credential: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)]):
    return claims(request, credential.credentials if credential else None)


async def manager(current: Annotated[dict, Depends(user)]):
    if current["role"] != "manager":
        raise HTTPException(403, "Manager role required")


async def monitor_for(request: Request):
    return request.app.state.monitor


CurrentUser = Annotated[dict, Depends(user)]
Campus = Annotated[Monitor, Depends(monitor_for)]
From = Annotated[int | None, Query(alias="from", ge=SQLITE_MIN_INT, le=SQLITE_MAX_INT)]
To = Annotated[int | None, Query(alias="to", ge=SQLITE_MIN_INT, le=SQLITE_MAX_INT)]


@api.get("/health")
async def health():
    return {"status": "ok"}


@api.get("/ready", include_in_schema=False)
async def ready(campus: Campus):
    if not campus.ready:
        raise HTTPException(503, "Waiting for MQTT subscriptions")
    return {"status": "ok"}


@api.post("/auth/login")
async def login(body: Login, request: Request):
    password = request.app.state.accounts.get(body.username)
    if password is None or not hmac.compare_digest(password.encode(), body.password.encode(errors="surrogatepass")):
        raise HTTPException(401, "Invalid username or password")
    token = jwt.encode({
        "sub": body.username,
        "role": body.username,
        "exp": now_ms() // 1000 + TOKEN_SECONDS,
    }, request.app.state.jwt_secret, algorithm="HS256")
    return {"access_token": token, "token_type": "bearer", "role": body.username}


@api.get("/devices")
async def devices(_: CurrentUser, campus: Campus):
    at = now_ms()
    return [device.summary(at) for device in campus.devices.values()]


def validate_range(start, end):
    if start is not None and end is not None and start > end:
        raise HTTPException(422, "from must be less than or equal to to")


@api.get("/readings")
async def readings(
    _: CurrentUser, campus: Campus, device_id: Annotated[str, Query(min_length=1)],
    start: From = None, end: To = None, limit: Annotated[int, Query(ge=1, le=10000)] = 1000,
    cursor: Annotated[str | None, Query(pattern=r"^[0-9]+$", max_length=19)] = None,
):
    validate_range(start, end)
    after = int(cursor) if cursor is not None else -1
    if after > SQLITE_MAX_INT:
        raise HTTPException(422, "Invalid cursor")
    if device_id not in campus.devices:
        raise HTTPException(404, "Unknown device")
    return campus.store.readings(device_id, start, end, limit, after)


@api.get("/alerts")
async def alerts(_: CurrentUser, campus: Campus, start: From = None, end: To = None):
    validate_range(start, end)
    return {"items": campus.store.alerts(start, end)}


@api.post("/devices/{device_id}/commands", dependencies=[Depends(manager)])
async def command(
    device_id: str, body: CommandRequest, campus: Campus,
    idempotency_key: Annotated[str | None, Header()] = None,
):
    device = campus.devices.get(device_id)
    if device is None:
        raise HTTPException(404, "Unknown device")
    if device.kind != "vent":
        raise HTTPException(422, "Only ventilation devices accept commands")
    return await campus.send_command(device, body.action, idempotency_key)


@api.get("/events")
async def events(
    request: Request, campus: Campus, token: str | None = None, view: Literal["dashboard"] | None = None,
):
    expiration = claims(request, token)["exp"]

    async def stream():
        queue = asyncio.Queue(maxsize=512)
        campus.streams[queue] = view == "dashboard"
        try:
            yield ": connected\n\n"
            while (remaining := expiration - now_ms() / 1000) > 0:
                try:
                    item = await asyncio.wait_for(queue.get(), timeout=min(10, remaining))
                except TimeoutError:
                    yield ": heartbeat\n\n"
                    continue
                if item is None:
                    break
                name, payload = item
                data = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
                yield f"event: {name}\ndata: {data}\n\n"
        finally:
            campus.streams.pop(queue, None)

    return StreamingResponse(stream(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})


@api.get("/dashboard")
async def dashboard(_: CurrentUser, campus: Campus):
    at = now_ms()
    summaries = []
    for device in campus.devices.values():
        if device.kind == "imu":
            window, limit = 15_000, 128
        elif device.kind in ("co2", "vent"):
            window, limit = 1_800_000, 1801
        else:
            window, limit = 300_000, 300
        readings = campus.store.latest_readings(
            device.device_id, at - window, limit, include_previous=device.kind in ("door", "occupancy", "vent")
        )
        summary = {**device.summary(at), "readings": readings}
        if device.kind == "power":
            summary["energy_usage"] = campus.store.energy_usage(device.device_id, at)
        summaries.append(summary)
    return {
        "topic_prefix": campus.prefix,
        "server_time": at,
        "power_overload_watts": POWER_OVERLOAD_WATTS,
        "co2_alert_ppm": CO2_ALERT_PPM,
        "vent_stale_ms": VENT_STALE_MS,
        "devices": summaries,
        "alerts": campus.store.alerts(latest_limit=100),
    }


app.include_router(api)
app.mount("/", DashboardFiles(directory=Path(__file__).with_name("static"), html=True), name="dashboard")
