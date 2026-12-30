"""Relay up to three remote guest seats through the public EMQX MQTT broker.

The host keeps running this Python server; a small built-in MQTT client talks
to broker.emqx.io:8883 (TLS). Each guest page is a standalone HTML file that
connects to the same broker via wss://broker.emqx.io:8084/mqtt and exchanges
the regular JSON protocol wrapped in two per-table topics. The session id
keeps multiple guests on the same topics independent:

    buckshot/v1/<invite-key>/up   guests -> host
    buckshot/v1/<invite-key>/dn   host   -> guests

<invite-key> is the table's 6-digit numeric invite code, which also serves as
the room code.  A hello for a code with no live table gets room_not_found /
seat_expired; the broker itself only ever sees the topic name.

The public broker occasionally drops QoS 0 messages, so both directions run a
small ack/retransmit layer on top:
    guest -> host : {"sid": s, "id": n, "ack": seq, "data": {...}}
    host -> guest : {"sid": s, "seq": n, "data": {...}}
Host messages stay queued until the guest acks their seq; guest messages are
retried until the bridge acks their id and are deduplicated by id.
"""

from __future__ import annotations

import asyncio
import json
import secrets
import ssl
import time

from aiohttp import web

# Injected by install(): the server file runs as __main__, so importing the
# module by name would load a second copy whose tables dict is always empty.
_srv = None

BROKER_HOST = "broker.emqx.io"
BROKER_PORT = 8883
TOPIC_PREFIX = "buckshot/v1/"
UP_FILTER = TOPIC_PREFIX + "+/up"
KEEPALIVE = 30
STALE_AFTER = 12.0
REAP_INTERVAL = 1.0
RECONNECT_DELAY = 3.0
RESEND_AFTER = 1.6   # re-publish an unacked host->guest message after this
PENDING_TTL = 30.0   # give up on a message the guest never acknowledged
DRAIN_TTL = 40.0     # keep flushing a closed guest socket at most this long


# ---------------------------------------------------------------------------
# Minimal MQTT 3.1.1 client (QoS 0, clean session, TLS)
# ---------------------------------------------------------------------------

def _varint(n: int) -> bytes:
    out = bytearray()
    while True:
        digit = n % 128
        n //= 128
        if n:
            out.append(digit | 0x80)
        else:
            out.append(digit)
            return bytes(out)


def _enc_str(s: str) -> bytes:
    raw = s.encode("utf-8")
    return len(raw).to_bytes(2, "big") + raw


def _packet(first: int, body: bytes = b"") -> bytes:
    return bytes([first]) + _varint(len(body)) + body


class MqttClient:
    def __init__(self, host: str, port: int, on_message, on_ready=None):
        self.host = host
        self.port = port
        self.on_message = on_message
        self.on_ready = on_ready
        self.client_id = "buckshot-host-" + secrets.token_hex(6)
        self.connected = asyncio.Event()
        self._reader: asyncio.StreamReader | None = None
        self._writer: asyncio.StreamWriter | None = None
        self._write_lock = asyncio.Lock()
        self._had_session = False
        self._last_err_print = 0.0

    async def run(self):
        failures = 0
        while True:
            try:
                await self._session()
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                failures += 1
                now = time.time()
                if failures == 1 or now - self._last_err_print >= 30:
                    self._last_err_print = now
                    print(f"[MQTT 中转] 暂时连不上公共中转（{exc}），自动重试中…", flush=True)
            await asyncio.sleep(RECONNECT_DELAY)

    async def close(self):
        writer = self._writer
        if writer is None:
            return
        try:
            writer.write(_packet(0xE0))
            await asyncio.wait_for(writer.drain(), timeout=2)
        except Exception:
            pass

    async def _session(self):
        ctx = ssl.create_default_context()
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection(self.host, self.port, ssl=ctx, server_hostname=self.host),
            timeout=15,
        )
        self._reader, self._writer = reader, writer
        try:
            body = (_enc_str("MQTT") + bytes([4, 0x02])
                    + KEEPALIVE.to_bytes(2, "big") + _enc_str(self.client_id))
            writer.write(_packet(0x10, body))
            await writer.drain()
            ptype, _flags, payload = await asyncio.wait_for(self._read_packet(), timeout=15)
            if ptype != 2 or len(payload) < 2 or payload[1] != 0:
                rc = payload[1] if len(payload) > 1 else "?"
                raise ConnectionError(f"CONNACK 被拒绝 rc={rc}")
            writer.write(_packet(0x82, (1).to_bytes(2, "big") + _enc_str(UP_FILTER) + bytes([0])))
            await writer.drain()
            while True:
                ptype, _flags, _payload = await asyncio.wait_for(self._read_packet(), timeout=15)
                if ptype == 9:
                    break
            self.connected.set()
            again = self._had_session
            self._had_session = True
            print("[MQTT 中转] 已连接 broker.emqx.io，可以邀请好友了。" if not again
                  else "[MQTT 中转] 已重新连接 broker.emqx.io。", flush=True)
            pinger = asyncio.create_task(self._ping_loop(writer))
            try:
                if again and self.on_ready is not None:
                    await self.on_ready()
                while True:
                    ptype, flags, payload = await asyncio.wait_for(
                        self._read_packet(), timeout=KEEPALIVE * 2 + 10)
                    if ptype == 3:
                        qos = (flags >> 1) & 3
                        if len(payload) < 2:
                            continue
                        tlen = int.from_bytes(payload[:2], "big")
                        topic = payload[2:2 + tlen].decode("utf-8", "replace")
                        idx = 2 + tlen + (2 if qos > 0 else 0)
                        try:
                            await self.on_message(topic, payload[idx:])
                        except Exception:
                            pass
            finally:
                pinger.cancel()
        finally:
            self.connected.clear()
            self._reader = self._writer = None
            try:
                writer.close()
            except Exception:
                pass

    async def _ping_loop(self, writer):
        try:
            while True:
                await asyncio.sleep(KEEPALIVE / 2)
                writer.write(_packet(0xC0))
                await writer.drain()
        except (asyncio.CancelledError, Exception):
            return

    async def _read_packet(self):
        first = (await self._reader.readexactly(1))[0]
        length = 0
        multiplier = 1
        while True:
            byte = (await self._reader.readexactly(1))[0]
            length += (byte & 0x7F) * multiplier
            if not byte & 0x80:
                break
            multiplier *= 128
        payload = await self._reader.readexactly(length) if length else b""
        return first >> 4, first & 0x0F, payload

    async def publish(self, topic: str, payload: bytes) -> bool:
        if not self.connected.is_set():
            return False
        async with self._write_lock:
            writer = self._writer
            if writer is None or not self.connected.is_set():
                return False
            try:
                writer.write(_packet(0x30, _enc_str(topic) + payload))
                await writer.drain()
                return True
            except Exception:
                try:
                    writer.close()
                except Exception:
                    pass
                return False


# ---------------------------------------------------------------------------
# Bridge: virtual guest socket + routing
# ---------------------------------------------------------------------------

class MqttGuestSocket:
    """WebSocket-lookalike passed to the server Conn for a remote MQTT guest.

    Every message gets a sequence number and stays in `pending` until the
    guest acknowledges it; the bridge re-publishes whatever is still unacked.
    """

    def __init__(self, bridge: "Bridge", key: str, sid: str):
        self.bridge = bridge
        self.key = key
        self.sid = sid
        self.closed = False
        self.closed_at: float | None = None
        self.last_seen = time.time()
        self.next_seq = 1
        # seq -> {"env": dict, "sent_at": float, "created": float}
        self.pending: dict[int, dict] = {}
        self.seen_ids: set[int] = set()

    def has_pending(self) -> bool:
        return bool(self.pending)

    def mark_closed(self):
        if not self.closed:
            self.closed = True
            self.closed_at = time.time()

    async def send_json(self, payload: dict):
        if self.closed:
            return
        seq = self.next_seq
        self.next_seq += 1
        now = time.time()
        env = {"sid": self.sid, "seq": seq, "data": payload}
        self.pending[seq] = {"env": env, "sent_at": now, "created": now}
        await self.bridge.publish_raw(self.key, "dn", env)

    async def send_ack(self, up_id: int):
        await self.bridge.publish_raw(self.key, "dn", {"sid": self.sid, "ack": up_id})

    def drop_acked(self, ack: int):
        for seq in [s for s in self.pending if s <= ack]:
            del self.pending[seq]

    async def resend_due(self, now: float, force: bool = False):
        for seq in sorted(self.pending):
            item = self.pending.get(seq)
            if item is None:
                continue
            if force or now - item["sent_at"] >= RESEND_AFTER:
                item["sent_at"] = now
                await self.bridge.publish_raw(self.key, "dn", item["env"])

    def expire(self, now: float):
        for seq in [s for s, item in self.pending.items()
                    if now - item["created"] > PENDING_TTL]:
            del self.pending[seq]

    async def close(self, code: int = 1000, message: bytes = b""):
        self.mark_closed()


class Bridge:
    def __init__(self, host: str = BROKER_HOST, port: int = BROKER_PORT):
        self.client = MqttClient(host, port, on_message=self._on_publish, on_ready=self._on_ready)
        # invite key -> session id -> (virtual socket, server connection).
        # Each remote player has an independent session in the same room.
        self.socks: dict[str, dict[str, tuple[MqttGuestSocket, object]]] = {}
        self.draining: list[MqttGuestSocket] = []
        self._tasks: list[asyncio.Task] = []

    async def start(self, app=None):
        print(f"[MQTT 中转] 正在连接 broker.emqx.io:{BROKER_PORT} …", flush=True)
        self._tasks = [
            asyncio.create_task(self.client.run()),
            asyncio.create_task(self._reap_loop()),
        ]

    async def stop(self, app=None):
        for task in self._tasks:
            task.cancel()
        self._tasks = []
        for group in list(self.socks.values()):
            for sock, _conn in list(group.values()):
                sock.mark_closed()
        self.socks.clear()
        self.draining.clear()
        await self.client.close()

    async def publish_raw(self, key: str, direction: str, payload: dict):
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        return await self.client.publish(TOPIC_PREFIX + key + "/" + direction, data)

    async def _on_ready(self):
        # Broker link came back after a drop: refresh every live table once.
        refreshed = set()
        for group in list(self.socks.values()):
            for sock, conn in list(group.values()):
                if sock.closed:
                    continue
                sock.last_seen = time.time()
                table = conn.table
                if (table is not None and id(table) not in refreshed
                        and _srv.tables.get(table.room.code) is table):
                    refreshed.add(id(table))
                    await _srv.broadcast(table)

    def _find_sock(self, key: str, sid: str) -> MqttGuestSocket | None:
        entry = self.socks.get(key, {}).get(sid)
        if entry is not None:
            return entry[0]
        for sock in reversed(self.draining):
            if sock.key == key and sock.sid == sid:
                return sock
        return None

    def _retire(self, key: str, sock: MqttGuestSocket):
        sock.mark_closed()
        group = self.socks.get(key)
        if group is not None:
            for sid, entry in list(group.items()):
                if entry[0] is sock:
                    group.pop(sid, None)
            if not group:
                self.socks.pop(key, None)
        if sock.has_pending() and sock not in self.draining:
            self.draining.append(sock)

    async def _on_publish(self, topic: str, payload: bytes):
        if not topic.startswith(TOPIC_PREFIX) or not topic.endswith("/up"):
            return
        key = topic[len(TOPIC_PREFIX):-len("/up")]
        try:
            env = json.loads(payload.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            return
        if not isinstance(env, dict):
            return
        sid = env.get("sid") if isinstance(env.get("sid"), str) else ""
        ack = env.get("ack") if isinstance(env.get("ack"), int) and not isinstance(env.get("ack"), bool) else None
        up_id = env.get("id") if isinstance(env.get("id"), int) and not isinstance(env.get("id"), bool) else None
        data = env.get("data") if isinstance(env.get("data"), dict) else None

        if ack is not None:
            sock = self._find_sock(key, sid)
            if sock is not None:
                sock.last_seen = time.time()
                sock.drop_acked(ack)
        if data is None or not isinstance(data.get("type"), str):
            return

        table = _srv.tables.get(key) if len(key) == 6 and key.isdigit() else None
        if table is None or not table.mqtt_secret or table.mqtt_secret != key:
            if data.get("type") == "hello":
                if data.get("action") == "resume":
                    reply = {"type": "error", "code": "seat_expired",
                             "message": "牌桌已不存在，请重新创建或加入"}
                else:
                    reply = {"type": "error", "code": "room_not_found",
                             "message": "牌局不存在或邀请码不正确"}
                out = {"sid": sid, "data": reply}
                if up_id is not None:
                    out["ack"] = up_id
                await self.publish_raw(key, "dn", out)
            return

        if data.get("type") == "hello":
            await self._on_hello(key, sid, up_id, data)
            return

        entry = self.socks.get(key, {}).get(sid)
        if entry is None:
            return
        sock, conn = entry
        sock.last_seen = time.time()
        if up_id is None:
            return
        if up_id in sock.seen_ids:
            await sock.send_ack(up_id)
            return
        if data.get("type") == "ping":
            self._remember(sock, up_id)
            await sock.send_ack(up_id)
            return
        await _srv.handle_message(conn, data)
        self._remember(sock, up_id)
        await sock.send_ack(up_id)

    @staticmethod
    def _remember(sock: MqttGuestSocket, up_id: int):
        sock.seen_ids.add(up_id)
        if len(sock.seen_ids) > 256:
            cutoff = up_id - 128
            sock.seen_ids = {i for i in sock.seen_ids if i > cutoff}

    async def _on_hello(self, key: str, sid: str, up_id: int | None, data: dict):
        entry = self.socks.get(key, {}).get(sid)
        if (entry is not None and up_id is not None
                and up_id in entry[0].seen_ids):
            # Retry of a hello already handled by this session.
            sock = entry[0]
            sock.last_seen = time.time()
            await sock.resend_due(time.time(), force=True)
            await sock.send_ack(up_id)
            return
        action = data.get("action")
        if action not in ("join", "resume"):
            out = {"sid": sid, "data": {"type": "error", "code": "bad_hello",
                                        "message": "连接握手失败"}}
            if up_id is not None:
                out["ack"] = up_id
            await self.publish_raw(key, "dn", out)
            return

        sock = MqttGuestSocket(self, key, sid)
        conn = _srv.Conn(sock)
        hello = dict(data)
        hello["room"] = key
        ok = await _srv.handle_hello(conn, action, hello)
        if up_id is not None:
            sock.seen_ids.add(up_id)
        if not ok:
            self._retire(key, sock)
            if up_id is not None:
                await sock.send_ack(up_id)
            return

        # A resume may take over an existing seat from another browser. Retire
        # only that seat's old session; other guests in the room stay connected.
        group = self.socks.setdefault(key, {})
        for old_sid, (old_sock, old_conn) in list(group.items()):
            if (old_sid != sid and old_conn.table is conn.table
                    and old_conn.seat == conn.seat):
                self._retire(key, old_sock)
        self.socks.setdefault(key, {})[sid] = (sock, conn)
        if up_id is not None:
            await sock.send_ack(up_id)

    async def _reap_loop(self):
        while True:
            await asyncio.sleep(REAP_INTERVAL)
            now = time.time()
            for key, group in list(self.socks.items()):
                for sid, (sock, conn) in list(group.items()):
                    current = self.socks.get(key, {}).get(sid)
                    if current is None or current[0] is not sock:
                        continue
                    if sock.closed:
                        self._retire(key, sock)
                        continue
                    if now - sock.last_seen > STALE_AFTER:
                        self._retire(key, sock)
                        try:
                            await _srv.handle_disconnect(conn)
                        except Exception:
                            pass
                        continue
                    sock.expire(now)
                    try:
                        await sock.resend_due(now)
                    except Exception:
                        pass
            for sock in list(self.draining):
                sock.expire(now)
                if not sock.has_pending() or (sock.closed_at is not None and now - sock.closed_at > DRAIN_TTL):
                    self.draining.remove(sock)
                    continue
                try:
                    await sock.resend_due(now)
                except Exception:
                    pass


BRIDGE_KEY = web.AppKey("mqtt_bridge", Bridge)


async def _startup(app: web.Application):
    await app[BRIDGE_KEY].start()


async def _cleanup(app: web.Application):
    await app[BRIDGE_KEY].stop()


def install(app: web.Application, server_module):
    global _srv
    _srv = server_module
    app[BRIDGE_KEY] = Bridge()
    app.on_startup.append(_startup)
    app.on_cleanup.append(_cleanup)
