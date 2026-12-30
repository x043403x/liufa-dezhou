"""HTTP + WebSocket server for Buckshot Hold'em."""

from __future__ import annotations

import asyncio
import json
import os
import secrets
import socket
import sys
import time
from pathlib import Path

from aiohttp import WSMsgType, web

import game
import guest_host
import mqtt_bridge

ROOT = Path(__file__).resolve().parent
STATIC_DIR = ROOT / "static"

ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
tables: dict[str, "Table"] = {}
BRIDGE_ENABLED = False
GUEST_TASK = web.AppKey("guest_host_task", asyncio.Task)


class Table:
    def __init__(self, room: game.Room):
        self.room = room
        self.ws: list[web.WebSocketResponse | None] = [None] * room.max_players
        self.grace: list[asyncio.Task | None] = [None] * room.max_players
        self.phase_task: asyncio.Task | None = None
        self.created_at = time.time()
        self.mqtt_secret: str | None = None


class Conn:
    def __init__(self, ws: web.WebSocketResponse):
        self.ws = ws
        self.table: Table | None = None
        self.seat: int | None = None


# ---------------------------------------------------------------------------
# Sending helpers
# ---------------------------------------------------------------------------

async def send(ws, payload: dict):
    if ws is None or ws.closed:
        return
    try:
        await ws.send_json(payload)
    except Exception:
        pass


async def send_error(ws, message: str, code: str = "error"):
    await send(ws, {"type": "error", "code": code, "message": message})


async def broadcast(table: Table):
    now = game.now_ms()
    for seat in range(table.room.max_players):
        ws = table.ws[seat]
        if ws is None or ws.closed:
            continue
        payload = {"type": "state"}
        payload.update(table.room.state_for(seat, now))
        if seat == table.room.host_seat and table.mqtt_secret and guest_host.current_url():
            payload["invite_base"] = guest_host.current_url()
        await send(ws, payload)


# ---------------------------------------------------------------------------
# Timers
# ---------------------------------------------------------------------------

def cancel_grace(table: Table, seat: int):
    task = table.grace[seat]
    if task is not None and not task.done():
        task.cancel()
    table.grace[seat] = None


def schedule_grace(table: Table, seat: int):
    cancel_grace(table, seat)
    delay = (game.GRACE_WAITING_SECONDS if table.room.phase == "waiting"
             else game.GRACE_GAME_SECONDS)
    table.grace[seat] = asyncio.create_task(grace_runner(table, seat, delay))


def disarm_phase(table: Table):
    task = table.phase_task
    if task is not None and not task.done() and task is not asyncio.current_task():
        task.cancel()


def arm_phase(table: Table):
    room = table.room
    if room.phase not in ("showdown", "shot") or room.phase_ends_at is None:
        return
    disarm_phase(table)
    table.phase_task = asyncio.create_task(
        phase_runner(table, room.phase, room.phase_ends_at)
    )


async def phase_runner(table: Table, phase: str, ends: int):
    room = table.room
    try:
        while True:
            delay = (ends - game.now_ms()) / 1000.0
            if delay > 0:
                await asyncio.sleep(delay)
            if (tables.get(room.code) is not table or room.phase != phase
                    or room.phase_ends_at != ends):
                return
            if phase == "showdown":
                room.after_showdown()
            elif phase == "shot":
                room.after_shot()
            else:
                return
            await broadcast(table)
            if room.phase in ("showdown", "shot") and room.phase_ends_at is not None:
                phase = room.phase
                ends = room.phase_ends_at
                continue
            return
    except asyncio.CancelledError:
        return


async def grace_runner(table: Table, seat: int, delay: float):
    try:
        await asyncio.sleep(delay)
    except asyncio.CancelledError:
        return
    room = table.room
    if tables.get(room.code) is not table:
        return
    ws = table.ws[seat]
    if ws is not None and not ws.closed:
        return
    p = room.players[seat]
    if p is None or p.connected or p.gone:
        return

    if room.phase == "waiting":
        if seat == room.host_seat:
            await dissolve_table(
                table,
                reason="host_left",
                message="房主掉线超时，房间已解散",
                notify_seats=tuple(s for s in range(room.max_players) if s != seat),
            )
        else:
            room.remove_player(seat)
            await broadcast(table)
        return

    disarm_phase(table)
    room.forfeit(seat)
    await broadcast(table)
    await maybe_cleanup(table)


async def maybe_cleanup(table: Table):
    room = table.room
    if any(ws is not None and not ws.closed for ws in table.ws):
        return
    if all(p is None or p.gone for p in room.players):
        await dissolve_table(table, reason="expired", message="", notify_seats=())


async def dissolve_table(table: Table, reason: str, message: str,
                         notify_seats=None, leaver_ws=None):
    room = table.room
    if notify_seats is None:
        notify_seats = tuple(range(room.max_players))
    if tables.get(room.code) is table:
        del tables[room.code]
    disarm_phase(table)
    for s in range(room.max_players):
        cancel_grace(table, s)
        ws = table.ws[s]
        table.ws[s] = None
        if ws is None or ws.closed:
            continue
        if ws is leaver_ws:
            await send(ws, {"type": "left"})
        elif s in notify_seats:
            await send(ws, {"type": "room_closed", "reason": reason, "message": message})
        try:
            await ws.close()
        except Exception:
            pass


# ---------------------------------------------------------------------------
# Validation helpers
# ---------------------------------------------------------------------------

def gen_player_id() -> str:
    return "".join(secrets.choice(ALPHABET) for _ in range(7))


def clean_name(raw):
    if raw is None:
        raw = ""
    if not isinstance(raw, str):
        return None, "昵称格式无效"
    s = "".join(ch for ch in raw if ch.isprintable())
    s = " ".join(s.split())
    if not s:
        s = gen_player_id()
    if len(s) > 12:
        return None, "昵称最多 12 个字符"
    return s, None


def normalize_code(raw) -> str:
    if not isinstance(raw, str):
        return ""
    return "".join(ch for ch in raw.upper() if ch.isalnum())[:8]


def gen_code() -> str:
    for _ in range(200):
        code = "".join(secrets.choice(ALPHABET) for _ in range(4))
        if code not in tables:
            return code
    raise RuntimeError("no room code available")


def gen_online_code() -> str:
    for _ in range(200):
        code = str(secrets.randbelow(900000) + 100000)
        if code not in tables:
            return code
    raise RuntimeError("no invite code available")


def invite_code_for(table: Table) -> str | None:
    return table.room.code if table.mqtt_secret else None


def welcome_payload(table: Table, seat: int, name: str, token: str) -> dict:
    payload = {"type": "welcome", "room": table.room.code, "seat": seat,
               "token": token, "name": name}
    if seat == table.room.host_seat:
        invite = invite_code_for(table)
        if invite:
            payload["invite"] = invite
            base = guest_host.current_url()
            if base:
                payload["invite_base"] = base
    return payload


# ---------------------------------------------------------------------------
# WebSocket protocol
# ---------------------------------------------------------------------------

async def handle_hello(conn: Conn, action, hello: dict) -> bool:
    ws = conn.ws
    if action == "create":
        name, err = clean_name(hello.get("name"))
        if err:
            await send_error(ws, err, "name_invalid")
            return False
        max_players = hello.get("max_players", game.MIN_PLAYERS)
        if (isinstance(max_players, bool) or not isinstance(max_players, int)
                or max_players not in (game.MIN_PLAYERS, 3, game.MAX_PLAYERS)):
            await send_error(ws, "人数上限只能是 2、3 或 4 人", "max_players_invalid")
            return False
        code = gen_online_code() if BRIDGE_ENABLED else gen_code()
        room = game.Room(code, max_players=max_players)
        token = secrets.token_urlsafe(24)
        player = room.add_player(name, token)
        table = Table(room)
        if BRIDGE_ENABLED:
            table.mqtt_secret = code
        tables[code] = table
        table.ws[player.seat] = ws
        conn.table = table
        conn.seat = player.seat
        await send(ws, welcome_payload(table, player.seat, name, token))
        await broadcast(table)
        return True

    if action == "join":
        code = normalize_code(hello.get("room"))
        name, err = clean_name(hello.get("name"))
        if err:
            await send_error(ws, err, "name_invalid")
            return False
        table = tables.get(code)
        if table is None:
            await send_error(ws, "牌局不存在或邀请码不正确" if BRIDGE_ENABLED
                             else "房间不存在，请检查房间号", "room_not_found")
            return False
        room = table.room
        if room.phase != "waiting":
            await send_error(ws, "牌局已经开始，无法加入", "room_started")
            return False
        if all(p is not None for p in room.players):
            await send_error(ws, f"房间已满（最多 {room.max_players} 人）", "room_full")
            return False
        token = secrets.token_urlsafe(24)
        try:
            player = room.add_player(name, token)
        except game.GameError as exc:
            await send_error(ws, str(exc), "join_failed")
            return False
        cancel_grace(table, player.seat)
        table.ws[player.seat] = ws
        conn.table = table
        conn.seat = player.seat
        await send(ws, {
            "type": "welcome", "room": code, "seat": player.seat,
            "token": token, "name": name,
        })
        await broadcast(table)
        return True

    if action == "resume":
        code = normalize_code(hello.get("room"))
        token = hello.get("token") or ""
        table = tables.get(code)
        if table is None or not isinstance(token, str):
            await send_error(ws, "牌桌已不存在，请重新创建或加入", "seat_expired")
            return False
        room = table.room
        player = room.player_by_token(token)
        if player is None or player.gone:
            await send_error(ws, "座位信息已失效，请重新加入", "seat_expired")
            return False

        seat = player.seat
        old = table.ws[seat]
        if old is not None and old is not ws and not old.closed:
            await send(old, {"type": "replaced", "message": "你的座位已在其他页面打开"})
            try:
                await old.close(code=4001, message=b"replaced")
            except Exception:
                pass
        cancel_grace(table, seat)
        was_disconnected = not player.connected
        table.ws[seat] = ws
        player.connected = True
        player.disconnected_at = None
        conn.table = table
        conn.seat = seat
        await send(ws, welcome_payload(table, seat, player.name, token))
        if was_disconnected and room.phase != "waiting":
            room._add_log({"k": "system", "text": f"{player.name} 重新连接"})
            room._touch()
        await broadcast(table)
        return True

    await send_error(ws, "连接握手失败", "bad_hello")
    return False


async def handle_leave(conn: Conn):
    table = conn.table
    conn.table = None
    if table is None:
        await send(conn.ws, {"type": "left"})
        return
    room = table.room
    if tables.get(room.code) is not table:
        await send(conn.ws, {"type": "left"})
        return
    seat = conn.seat
    if room.phase == "waiting":
        if seat != room.host_seat:
            # A guest leaves the waiting room: free only that chair.
            if table.ws[seat] is conn.ws:
                table.ws[seat] = None
            cancel_grace(table, seat)
            room.remove_player(seat)
            await send(conn.ws, {"type": "left"})
            try:
                await conn.ws.close()
            except Exception:
                pass
            await broadcast(table)
            return
        # Host leaves while waiting: room dissolves for every guest.
        others = tuple(s for s in range(room.max_players) if s != seat)
        for other in others:
            if room.players[other] is not None:
                room.players[other].connected = False
        await dissolve_table(
            table, "host_left", "房主已离开，房间已解散",
            notify_seats=others, leaver_ws=conn.ws,
        )
        return

    if room.phase == "gameover":
        # Match already finished: dissolve the table for all remaining players.
        others = tuple(s for s in range(room.max_players) if s != seat)
        for other in others:
            if room.players[other] is not None:
                room.players[other].connected = False
        await dissolve_table(
            table, "opponent_left", "有玩家已离开，牌桌已解散",
            notify_seats=others, leaver_ws=conn.ws,
        )
        return

    # Active hand: leaving counts as a forfeit; the opponent wins the match
    # and keeps the table to see the result before returning to the lobby.
    disarm_phase(table)
    if table.ws[seat] is conn.ws:
        table.ws[seat] = None
    room.forfeit(seat)
    await send(conn.ws, {"type": "left"})
    try:
        await conn.ws.close()
    except Exception:
        pass
    await broadcast(table)
    await maybe_cleanup(table)


async def handle_message(conn: Conn, data: dict):
    mtype = data.get("type")
    if mtype == "ping":
        await send(conn.ws, {"type": "pong"})
        return
    if mtype == "leave":
        await handle_leave(conn)
        return
    table = conn.table
    if table is None or tables.get(table.room.code) is not table:
        return
    room = table.room
    seat = conn.seat
    if table.ws[seat] is not conn.ws:
        return

    if mtype == "start":
        if seat != room.host_seat:
            await send_error(conn.ws, "只有房主可以开始牌局", "not_host")
            return
        try:
            room.start_match()
        except game.GameError as exc:
            await send_error(conn.ws, str(exc), "cannot_start")
            return
        await broadcast(table)
        return

    if mtype == "action":
        action = data.get("action")
        if not isinstance(action, str):
            await send_error(conn.ws, "无效操作", "bad_action")
            return
        try:
            room.apply_action(seat, action)
        except game.GameError as exc:
            await send_error(conn.ws, str(exc), "illegal_action")
            await broadcast(table)
            return
        if room.phase in ("showdown", "shot"):
            arm_phase(table)
        await broadcast(table)
        return

    if mtype == "rematch":
        try:
            room.request_rematch(seat)
        except game.GameError as exc:
            await send_error(conn.ws, str(exc), "cannot_rematch")
            return
        await broadcast(table)
        return


async def handle_disconnect(conn: Conn):
    table = conn.table
    conn.table = None
    if table is None:
        return
    room = table.room
    if tables.get(room.code) is not table:
        return
    seat = conn.seat
    if table.ws[seat] is not conn.ws:
        return
    table.ws[seat] = None
    player = room.players[seat]
    if player is None:
        return
    player.connected = False
    player.disconnected_at = time.time()
    await broadcast(table)
    schedule_grace(table, seat)


async def ws_handler(request: web.Request):
    ws = web.WebSocketResponse(heartbeat=25, max_msg_size=8192)
    await ws.prepare(request)
    conn = Conn(ws)

    try:
        first = await asyncio.wait_for(ws.receive(), timeout=12)
    except asyncio.TimeoutError:
        await ws.close()
        return ws
    if first.type != WSMsgType.TEXT:
        await ws.close()
        return ws
    try:
        hello = json.loads(first.data)
    except (ValueError, TypeError):
        await ws.close()
        return ws
    if not isinstance(hello, dict) or hello.get("type") != "hello":
        await send_error(ws, "连接握手失败", "bad_hello")
        await ws.close()
        return ws

    ok = await handle_hello(conn, hello.get("action"), hello)
    if not ok:
        await ws.close()
        return ws

    try:
        async for msg in ws:
            if msg.type == WSMsgType.TEXT:
                try:
                    data = json.loads(msg.data)
                except (ValueError, TypeError):
                    continue
                if isinstance(data, dict):
                    await handle_message(conn, data)
            elif msg.type == WSMsgType.ERROR:
                break
    finally:
        await handle_disconnect(conn)
    return ws


# ---------------------------------------------------------------------------
# HTTP routes
# ---------------------------------------------------------------------------

@web.middleware
async def no_cache_middleware(request: web.Request, handler):
    response = await handler(request)
    if request.path == "/" or request.path.startswith("/static/"):
        response.headers["Cache-Control"] = "no-cache"
    return response


async def index(request: web.Request):
    return web.FileResponse(STATIC_DIR / "index.html")


async def favicon(request: web.Request):
    icon = STATIC_DIR / "favicon.svg"
    if icon.exists():
        return web.FileResponse(icon)
    raise web.HTTPNotFound()


async def server_info(request: web.Request):
    return web.json_response({"lan_ip": local_ip()}, headers={"Cache-Control": "no-store"})


async def start_bridge_extras(app: web.Application):
    async def ready():
        # The page URL arrived (or changed): tell hosts that are already waiting.
        for table in list(tables.values()):
            if table.mqtt_secret:
                await broadcast(table)

    app[GUEST_TASK] = asyncio.create_task(guest_host.publish(ready))


async def stop_bridge_extras(app: web.Application):
    task = app.get(GUEST_TASK)
    if task is not None and not task.done():
        task.cancel()
        try:
            await task
        except (asyncio.CancelledError, Exception):
            pass


def create_app() -> web.Application:
    app = web.Application(middlewares=[no_cache_middleware])
    app.router.add_get("/", index)
    app.router.add_get("/favicon.ico", favicon)
    app.router.add_get("/api/server-info", server_info)
    app.router.add_get("/ws", ws_handler)
    app.router.add_static("/static", STATIC_DIR, name="static")
    if BRIDGE_ENABLED:
        mqtt_bridge.install(app, sys.modules[__name__])
        app.on_startup.append(start_bridge_extras)
        app.on_cleanup.append(stop_bridge_extras)
    return app


def local_ip() -> str | None:
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.connect(("10.255.255.255", 1))
            return sock.getsockname()[0]
        finally:
            sock.close()
    except Exception:
        return None


def port_available(port: int) -> bool:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.bind(("0.0.0.0", port))
        return True
    except OSError:
        return False
    finally:
        sock.close()


def main():
    global BRIDGE_ENABLED
    port = int(os.environ.get("PORT", "8000"))
    for arg in sys.argv[1:]:
        if arg == "--bridge":
            BRIDGE_ENABLED = True
        elif arg.isdigit():
            port = int(arg)
    if not port_available(port):
        print(f"端口 {port} 已被占用，无法启动。")
        print(f"  · 如果「六发德州」已经在运行，直接打开 http://localhost:{port}")
        print(f"  · 如果是其他程序占用了端口，换一个端口启动：python server.py {port + 1}")
        sys.exit(1)
    ip = local_ip()
    print("=" * 56)
    print("  BUCKSHOT HOLD'EM  ·  六发德州")
    print("=" * 56)
    print(f"  Local :  http://localhost:{port}")
    if BRIDGE_ENABLED:
        print("  Online:  EMQX MQTT relay (broker.emqx.io, WSS + TLS)")
        print("           The waiting room copies an invite link + 6-digit code.")
    else:
        if ip:
            print(f"  LAN   :  http://{ip}:{port}   (share this with your friend)")
    print("  Press Ctrl+C to stop.")
    print("=" * 56)
    web.run_app(create_app(), host="0.0.0.0", port=port,
                access_log=None, print=None)


if __name__ == "__main__":
    main()
