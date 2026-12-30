import json
import random
import unittest

import game
import mqtt_bridge
import server


def make_room(count):
    room = game.Room(f"M{count:03d}", rng=random.Random(count), max_players=count)
    for seat in range(count):
        player = room.add_player(f"P{seat}", f"token-{seat}")
        assert player.seat == seat
    room.start_match()
    return room


class MultiplayerRulesTest(unittest.TestCase):
    def test_three_player_fold_miss_continues_same_hand(self):
        room = make_room(3)
        hand_no = room.hand_no
        room.hand.guns[0] = [0]
        room._fired_chamber = lambda: 1
        room.apply_action(0, "fold")
        self.assertEqual(room.phase, "shot")
        self.assertEqual(room.after_shot(), "betting")
        self.assertEqual(room.hand_no, hand_no)
        self.assertEqual(room.hand.turn, 1)
        self.assertEqual(room.hand.folded, {0})
        self.assertFalse(any(room.out))

    def test_three_player_fold_hit_eliminates_only_folder(self):
        room = make_room(3)
        room.hand.guns[0] = [0]
        room._fired_chamber = lambda: 0
        room.apply_action(0, "fold")
        room.after_shot()
        self.assertEqual(room.phase, "betting")
        self.assertTrue(room.out[0])
        self.assertEqual(room._alive_seats(), [1, 2])
        self.assertEqual(room.hand.turn, 1)
        room.forfeit(1)
        self.assertEqual(room.phase, "gameover")
        self.assertEqual(room.gameover["winner"], 2)

    def test_four_player_showdown_all_losers_fire(self):
        room = make_room(4)
        hand = room.hand
        hand.holes = [
            ["As", "Ks"],
            ["2c", "3d"],
            ["4h", "5s"],
            ["6c", "7d"],
        ]
        hand.board = ["Ah", "Ad", "Ac", "Kh", "Qh"]
        hand.street = 3
        for seat in range(4):
            hand.guns[seat] = [0]
        room._fired_chamber = lambda: 1
        room._begin_showdown()
        room.after_showdown()
        self.assertEqual(room.phase, "shot")
        self.assertEqual([s["shooter"] for s in room.shot["shots"]], [1, 2, 3])
        self.assertTrue(all(not s["hit"] for s in room.shot["shots"]))
        room.after_shot()
        self.assertEqual(room.phase, "betting")
        self.assertEqual(room.hand_no, 2)
        self.assertEqual(room.hand.button, 1)
        self.assertEqual(room._alive_seats(), [0, 1, 2, 3])

    def test_multiple_losers_can_be_eliminated_together(self):
        room = make_room(3)
        hand = room.hand
        hand.holes = [["As", "Ks"], ["2c", "3d"], ["4h", "5s"]]
        hand.board = ["Ah", "Ad", "Ac", "Kh", "Qh"]
        hand.street = 3
        hand.guns[1] = list(range(6))
        hand.guns[2] = list(range(6))
        room._begin_showdown()
        room.after_showdown()
        room.after_shot()
        self.assertEqual(room.phase, "gameover")
        self.assertEqual(room.gameover["winner"], 0)
        self.assertEqual(room.gameover["losers"], [1, 2])
        self.assertIsNone(room.gameover["loser"])
        self.assertEqual(room.scores, [1, 0, 0])

    def test_four_way_tie_at_six_bullets_is_draw(self):
        room = make_room(4)
        hand = room.hand
        hand.board = ["As", "Ks", "Qs", "Js", "Ts"]
        hand.holes = [["2c", "3d"], ["4c", "5d"], ["6c", "7d"], ["8c", "9d"]]
        hand.street = 3
        for seat in range(4):
            hand.guns[seat] = list(range(6))
        room._begin_showdown()
        room.after_showdown()
        self.assertEqual(len(room.shot["shots"]), 4)
        room.after_shot()
        self.assertEqual(room.phase, "gameover")
        self.assertIsNone(room.gameover["winner"])
        self.assertIsNone(room.gameover["loser"])
        self.assertEqual(room.gameover["reason"], "draw")
        self.assertEqual(room.scores, [0, 0, 0, 0])

    def test_dealer_rotates_to_next_surviving_seat(self):
        room = make_room(4)
        room.hand.button = 2
        room.hand_no = 3
        room.out[2] = True
        room._start_next_hand()
        self.assertEqual(room.hand.button, 3)

    def test_large_table_can_start_with_two_players(self):
        room = game.Room("M224", max_players=4)
        room.add_player("A", "a")
        room.add_player("B", "b")
        self.assertTrue(room.state_for(0)["can_start"])
        room.start_match()
        self.assertEqual(room.phase, "betting")
        self.assertEqual(len(room.hand.holes), 4)
        self.assertIsNone(room.hand.holes[2])
        self.assertIsNone(room.hand.holes[3])
        self.assertEqual(len(room.hand.guns), 4)
        state = room.state_for(0)
        self.assertEqual(state["max_players"], 4)
        self.assertIsNone(state["hand"]["holes"][1])


class FakeWebSocket:
    def __init__(self):
        self.closed = False
        self.readyState = 1
        self.messages = []

    async def send_json(self, payload):
        self.messages.append(payload)

    async def close(self):
        self.closed = True
        self.readyState = 3


class MultiplayerServerTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.old_tables = server.tables
        self.old_bridge_enabled = server.BRIDGE_ENABLED
        server.tables = {}
        server.BRIDGE_ENABLED = False

    async def asyncTearDown(self):
        for table in server.tables.values():
            server.disarm_phase(table)
            for task in table.grace:
                if task:
                    task.cancel()
        server.tables = self.old_tables
        server.BRIDGE_ENABLED = self.old_bridge_enabled

    async def test_create_join_fill_and_start_four_player_table(self):
        sockets = [FakeWebSocket() for _ in range(5)]
        conns = [server.Conn(ws) for ws in sockets]
        created = await server.handle_hello(
            conns[0], "create", {"type": "hello", "name": "Host", "max_players": 4}
        )
        self.assertTrue(created)
        code = conns[0].table.room.code
        table = server.tables[code]
        self.assertEqual(table.room.max_players, 4)
        self.assertEqual(len(table.ws), 4)

        for seat in range(1, 4):
            joined = await server.handle_hello(
                conns[seat], "join", {"type": "hello", "name": f"P{seat}", "room": code}
            )
            self.assertTrue(joined)
            self.assertEqual(conns[seat].seat, seat)

        full = await server.handle_hello(
            conns[4], "join", {"type": "hello", "name": "Late", "room": code}
        )
        self.assertFalse(full)
        self.assertEqual(sockets[4].messages[-1]["code"], "room_full")

        await server.handle_message(conns[0], {"type": "start"})
        self.assertEqual(table.room.phase, "betting")
        self.assertEqual(len(table.room.hand.holes), 4)
        for seat in range(4):
            states = [m for m in sockets[seat].messages if m.get("type") == "state"]
            self.assertTrue(states)
            self.assertEqual(states[-1]["max_players"], 4)
            self.assertEqual(len(states[-1]["players"]), 4)

    async def test_room_data_is_cleared_after_last_player_leaves(self):
        sockets = [FakeWebSocket() for _ in range(2)]
        conns = [server.Conn(ws) for ws in sockets]
        self.assertTrue(await server.handle_hello(
            conns[0], "create", {"type": "hello", "name": "Host", "max_players": 2}
        ))
        code = conns[0].table.room.code
        self.assertTrue(await server.handle_hello(
            conns[1], "join", {"type": "hello", "name": "Guest", "room": code}
        ))
        await server.handle_message(conns[0], {"type": "start"})
        self.assertIn(code, server.tables)

        await server.handle_message(conns[0], {"type": "leave"})
        self.assertIn(code, server.tables)
        await server.handle_message(conns[1], {"type": "leave"})
        self.assertEqual(server.tables, {})

    async def test_invalid_table_size_is_rejected(self):
        ws = FakeWebSocket()
        conn = server.Conn(ws)
        ok = await server.handle_hello(
            conn, "create", {"type": "hello", "name": "Host", "max_players": 5}
        )
        self.assertFalse(ok)
        self.assertEqual(ws.messages[-1]["code"], "max_players_invalid")
        self.assertEqual(server.tables, {})


class MultiplayerMqttTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.old_tables = server.tables
        self.old_bridge_enabled = server.BRIDGE_ENABLED
        self.old_mqtt_server = mqtt_bridge._srv
        server.tables = {}
        server.BRIDGE_ENABLED = True
        mqtt_bridge._srv = server

    async def asyncTearDown(self):
        server.tables = self.old_tables
        server.BRIDGE_ENABLED = self.old_bridge_enabled
        mqtt_bridge._srv = self.old_mqtt_server

    async def test_three_remote_guests_and_targeted_resume(self):
        room = game.Room("123456", max_players=4)
        table = server.Table(room)
        table.mqtt_secret = room.code
        host = room.add_player("Host", "host-token")
        host_ws = FakeWebSocket()
        host_conn = server.Conn(host_ws)
        host_conn.table = table
        host_conn.seat = host.seat
        table.ws[host.seat] = host_ws
        server.tables[room.code] = table

        bridge = mqtt_bridge.Bridge()
        bridge.published = []

        async def capture(key, direction, payload):
            bridge.published.append((key, direction, payload))
            return True

        bridge.publish_raw = capture
        for up_id, (sid, name) in enumerate((("guest-a", "A"), ("guest-b", "B"), ("guest-c", "C")), start=1):
            envelope = {
                "sid": sid,
                "id": up_id,
                "data": {"type": "hello", "action": "join", "name": name},
            }
            await bridge._on_publish(
                f"buckshot/v1/{room.code}/up", json.dumps(envelope).encode("utf-8")
            )
            self.assertIn(sid, bridge.socks.get(room.code, {}), bridge.published)
        self.assertEqual(set(bridge.socks[room.code]), {"guest-a", "guest-b", "guest-c"})
        self.assertEqual([p.name if p else None for p in room.players], ["Host", "A", "B", "C"])
        self.assertEqual(bridge.socks[room.code]["guest-b"][1].seat, 2)

        old_a = bridge.socks[room.code]["guest-a"][0]
        other_b = bridge.socks[room.code]["guest-b"][0]
        resume_token = room.players[1].token
        resume_envelope = {
            "sid": "guest-a-new",
            "id": 99,
            "data": {"type": "hello", "action": "resume", "name": "A", "token": resume_token},
        }
        await bridge._on_publish(
            f"buckshot/v1/{room.code}/up", json.dumps(resume_envelope).encode("utf-8")
        )
        self.assertTrue(old_a.closed)
        self.assertFalse(other_b.closed)
        self.assertNotIn("guest-a", bridge.socks[room.code])
        self.assertEqual(bridge.socks[room.code]["guest-a-new"][1].seat, 1)
        self.assertEqual(bridge.socks[room.code]["guest-b"][1].seat, 2)
        self.assertEqual(bridge.socks[room.code]["guest-c"][1].seat, 3)

        # Non-hello actions are routed only to the matching session/seat.
        await server.handle_message(host_conn, {"type": "start"})
        await server.handle_message(host_conn, {"type": "action", "action": "check"})
        action_envelope = {
            "sid": "guest-a-new",
            "id": 100,
            "data": {"type": "action", "action": "check"},
        }
        await bridge._on_publish(
            f"buckshot/v1/{room.code}/up", json.dumps(action_envelope).encode("utf-8")
        )
        self.assertEqual(room.phase, "betting")
        self.assertEqual(room.hand.turn, 2)


if __name__ == "__main__":
    unittest.main()
