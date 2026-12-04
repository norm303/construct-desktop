"""Remote control: a phone (or any browser) drives the Work session running in a Construct
desktop app on another computer. Nothing runs here; the server only relays.

  desktop app  --POST /api/remote/poll-->    waits for commands (run, approve, stop, reset)
  desktop app  --POST /api/remote/events-->  the agent's events, as they happen
  phone        --GET  /api/remote/devices--> the desktop apps that allow remote control
  phone        --GET  /api/remote/stream/x-> the session so far, then live events (SSE)
  phone        --POST /api/remote/command/x-> a command for that desktop app

Approvals still happen per action: the phone's Approve is the same as clicking it on the
computer. State is kept in memory only; a desktop app re-sends its session if the server
restarts.
"""
import asyncio
import time

ONLINE_S = 45          # a desktop app polls every ~25 s
BACKLOG = 3000         # events kept per session


class Device:
    def __init__(self, did: str):
        self.id = did
        self.info: dict = {}
        self.last_seen = 0.0
        self.events: list[tuple[int, dict]] = []
        self.seq = 0
        self.commands: list[dict] = []
        self.has_command = asyncio.Event()
        self.new_event = asyncio.Event()

    def public(self) -> dict:
        i = self.info
        return {"id": self.id, "name": i.get("name") or self.id, "platform": i.get("platform", ""),
                "folder": i.get("folder", ""), "busy": bool(i.get("busy")), "version": i.get("version", ""),
                "online": time.time() - self.last_seen < ONLINE_S, "seq": self.seq}

    def add(self, events: list[dict], reset: bool = False):
        if reset:
            self.events = []
            self.seq += 1
            self.events.append((self.seq, {"type": "session"}))
        for ev in events:
            self.seq += 1
            self.events.append((self.seq, ev))
        del self.events[:-BACKLOG]
        self.new_event.set()
        self.new_event = asyncio.Event()


devices: dict[str, Device] = {}


def device(did: str) -> Device:
    did = str(did)[:64]
    if did not in devices:
        devices[did] = Device(did)
    return devices[did]


async def poll(body: dict) -> dict:
    """A desktop app checks in and waits up to 25 s for commands."""
    d = device(body["device"])
    d.info = {k: body.get(k) for k in ("name", "platform", "folder", "busy", "version")}
    d.last_seen = time.time()
    if not d.commands:
        try:
            await asyncio.wait_for(d.has_command.wait(), 25)
        except asyncio.TimeoutError:
            pass
    d.last_seen = time.time()
    cmds, d.commands = d.commands, []
    d.has_command.clear()
    return {"commands": cmds}


def push(body: dict) -> dict:
    d = device(body["device"])
    d.last_seen = time.time()
    if "busy" in body:
        d.info["busy"] = bool(body["busy"])
    d.add([e for e in body.get("events") or [] if isinstance(e, dict)], reset=bool(body.get("reset")))
    return {"seq": d.seq}


def command(did: str, cmd: dict) -> dict:
    d = devices.get(did)
    if not d or not d.public()["online"]:
        return {"error": "That computer isn't connected. Open the Construct app on it and turn on remote control in its Settings."}
    kind = cmd.get("type")
    if kind not in ("run", "approve", "stop", "reset"):
        return {"error": "unknown command"}
    d.commands.append({k: cmd.get(k) for k in ("type", "text", "id", "answer")})
    d.has_command.set()
    return {"ok": True}


async def stream(did: str, after: int, disconnected):
    """The session so far (events after `after`), then live events, as SSE lines."""
    import json
    d = device(did)
    last = after
    if last > d.seq:                  # the server restarted since: numbering began again
        last = 0
        yield f"data: {json.dumps({'type': 'session'})}\n\n"
    yield f"data: {json.dumps({'type': 'device', **d.public()})}\n\n"
    while not await disconnected():
        waiter = d.new_event
        fresh = [(s, e) for s, e in d.events if s > last]
        if fresh and fresh[0][0] > last + 1 and last:
            # Missed events were dropped from the backlog: start the view over.
            yield f"data: {json.dumps({'type': 'session'})}\n\n"
        for s, e in fresh:
            yield f"data: {json.dumps({**e, 'seq': s})}\n\n"
            last = s
        try:
            await asyncio.wait_for(waiter.wait(), 15)
        except asyncio.TimeoutError:
            yield f"data: {json.dumps({'type': 'device', **d.public()})}\n\n"     # keep-alive + status
