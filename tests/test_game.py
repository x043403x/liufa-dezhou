import math
import random
import unittest

import game


def new_room(seed=1, start=True):
    room = game.Room("TEST", rng=random.Random(seed))
    room.add_player("甲", "token-a")
    room.add_player("乙", "token-b")
    if start:
        room.start_match()
    return room


def check_both(room):
    first = room.hand.turn
    room.apply_action(first, "check")
    room.apply_action(first ^ 1, "check")


def force_fold_shot(room, seat=0, hit=False, chamber=None):
    gun = room.hand.guns[seat]
    if chamber is None:
        chamber = gun[0]
    blank = next(c for c in range(6) if c not in gun)
    fired = chamber if hit else blank
    room._fired_chamber = lambda: fired
    room.apply_action(seat, "fold")


class RoomFlowTest(unittest.TestCase):
    def test_setup_and_privacy(self):
        room = new_room(seed=1)
        self.assertEqual(room.phase, "betting")
        h = room.hand
        self.assertEqual(h.hand_no, 1)
        self.assertEqual(h.bullets(0), 1)
        self.assertEqual(h.bullets(1), 1)
        self.assertEqual(h.level(), 1)
        self.assertEqual(len(h.guns), 2)
        for seat in (0, 1):
            self.assertEqual(len(h.guns[seat]), 1)
            self.assertTrue(0 <= h.guns[seat][0] < 6)
        self.assertEqual(h.turn, 0)
        self.assertEqual(h.button, 0)
        self.assertEqual(h.board, [])
        self.assertEqual(len(h.holes[0]), 2)
        self.assertEqual(len(h.holes[1]), 2)

        all_cards = h.deck + h.holes[0] + h.holes[1]
        self.assertEqual(len(all_cards), 52)
        self.assertEqual(len(set(all_cards)), 52)

        s0 = room.state_for(0)
        s1 = room.state_for(1)
        self.assertIsNotNone(s0["hand"]["holes"][0])
        self.assertIsNone(s0["hand"]["holes"][1])
        self.assertIsNone(s1["hand"]["holes"][0])
        self.assertIsNotNone(s1["hand"]["holes"][1])
        self.assertIsNone(s0["hand"]["hint"])
        self.assertIsNone(s1["hand"]["legal"])
        self.assertEqual(s0["scores"], [0, 0])
        self.assertEqual(s0["match_no"], 1)

        # both guns are public: seat, bullet count and loaded chambers
        guns = s0["hand"]["guns"]
        self.assertEqual([g["seat"] for g in guns], [0, 1])
        self.assertEqual([g["bullets"] for g in guns], [1, 1])
        self.assertEqual(guns[0]["chambers"], list(h.guns[0]))
        self.assertEqual(guns[1]["chambers"], list(h.guns[1]))
        self.assertEqual(s0["hand"]["level"], 1)

        legal = s0["hand"]["legal"]
        self.assertFalse(legal["facing_allin"])
        self.assertEqual(legal["own"], 1)
        self.assertEqual(legal["opp"], 1)
        self.assertEqual(legal["level"], 1)
        self.assertEqual(legal["to_call"], 0)
        self.assertTrue(legal["can_check"])
        self.assertFalse(legal["can_call"])
        self.assertEqual(legal["call_to"], 1)
        self.assertTrue(legal["can_raise"])
        self.assertEqual(legal["raise_to"], 2)
        self.assertTrue(legal["can_allin"])

    def test_fold_miss_starts_next_hand_with_alternating_button(self):
        room = new_room(seed=5)
        folded_gun = list(room.hand.guns[0])
        force_fold_shot(room, seat=0, hit=False)
        self.assertEqual(room.phase, "shot")
        shot = room.shot["shots"][0]
        self.assertEqual(len(room.shot["shots"]), 1)
        self.assertEqual(shot["shooter"], 0)
        self.assertEqual(shot["bullets"], 1)
        self.assertEqual(shot["chambers"], folded_gun)
        self.assertFalse(shot["hit"])
        # folded hands are never revealed
        self.assertIsNone(room.state_for(1)["hand"]["holes"][0])
        self.assertIsNone(room.showdown)

        result = room.after_shot()
        self.assertEqual(result, "betting")
        self.assertEqual(room.phase, "betting")
        self.assertEqual(room.hand_no, 2)
        self.assertEqual(room.hand.button, 1)
        self.assertEqual(room.hand.turn, 1)
        self.assertEqual(room.hand.bullets(0), 1)
        self.assertEqual(room.hand.bullets(1), 1)
        self.assertEqual(room.hand.level(), 1)
        self.assertEqual(room.scores, [0, 0])
        self.assertEqual(room.log[-1], {"k": "hand", "n": 2, "button": 1})

    def test_fold_hit_ends_match_and_rematch(self):
        room = new_room(seed=5)
        force_fold_shot(room, seat=0, hit=True)
        self.assertTrue(room.shot["shots"][0]["hit"])
        self.assertEqual(room.after_shot(), "gameover")
        go = room.gameover
        self.assertEqual(go["winner"], 1)
        self.assertEqual(go["loser"], 0)
        self.assertEqual(go["reason"], "shot")
        self.assertEqual(go["bullets"], 1)
        self.assertEqual(go["scores"], [0, 1])
        self.assertEqual(room.scores, [0, 1])
        self.assertIsNone(room.phase_ends_at)
        self.assertIsNone(room.shot)

        s0 = room.state_for(0)
        self.assertEqual(s0["phase"], "gameover")
        self.assertTrue(s0["gameover"]["can_rematch"])
        self.assertFalse(s0["players"][0]["rematch_ready"])

        room.request_rematch(0)
        self.assertEqual(room.phase, "gameover")
        self.assertTrue(room.state_for(1)["players"][0]["rematch_ready"])
        with self.assertRaises(game.GameError):
            room.apply_action(0, "check")

        room.request_rematch(1)
        self.assertEqual(room.phase, "betting")
        self.assertEqual(room.match_no, 2)
        self.assertEqual(room.hand_no, 1)
        self.assertEqual(room.scores, [0, 1])
        self.assertEqual(room.hand.button, 0)
        self.assertEqual(room.hand.bullets(0), 1)
        self.assertEqual(room.hand.bullets(1), 1)
        self.assertEqual(room.log[0]["k"], "system")
        self.assertIn("第 2 场", room.log[0]["text"])
        self.assertFalse(any(p["rematch_ready"] for p in room.state_for(0)["players"]))

    def test_check_through_all_streets_and_showdown(self):
        room = new_room(seed=11)
        check_both(room)
        h = room.hand
        self.assertEqual(h.street, 1)
        self.assertEqual(len(h.board), 3)
        self.assertEqual(h.turn, 1)
        self.assertEqual(h.bullets(0), 1)
        self.assertEqual(h.bullets(1), 1)
        hint = room.state_for(0)["hand"]["hint"]
        self.assertIsNotNone(hint)
        _, expected_label, _ = game.evaluate_cards(h.holes[0] + h.board)
        self.assertEqual(hint["label"], expected_label)

        check_both(room)
        self.assertEqual(h.street, 2)
        self.assertEqual(len(h.board), 4)
        self.assertEqual(h.turn, 1)
        check_both(room)
        self.assertEqual(h.street, 3)
        self.assertEqual(len(h.board), 5)
        self.assertEqual(h.turn, 1)
        check_both(room)

        self.assertEqual(room.phase, "showdown")
        self.assertIsNotNone(room.phase_ends_at)
        sd = room.showdown
        self.assertEqual(sd["reason"], "showdown")
        self.assertEqual(sd["bullets"], [1, 1])
        score0, label0, best0 = game.evaluate_cards(h.holes[0] + h.board)
        score1, label1, best1 = game.evaluate_cards(h.holes[1] + h.board)
        self.assertEqual(sd["hands"][0]["label"], label0)
        self.assertEqual(sd["hands"][1]["label"], label1)
        self.assertEqual(len(sd["hands"][0]["best5"]), 5)
        if score0 == score1:
            self.assertTrue(sd["tie"])
            self.assertIsNone(sd["winner"])
        else:
            self.assertEqual(sd["winner"], 0 if score0 > score1 else 1)
        # both holes revealed at showdown
        self.assertIsNotNone(room.state_for(0)["hand"]["holes"][1])
        self.assertIsNotNone(room.state_for(1)["hand"]["holes"][0])

        if not sd["tie"]:
            loser = sd["winner"] ^ 1
            loser_gun = list(h.guns[loser])
            blank = next(c for c in range(6) if c not in loser_gun)
            room._fired_chamber = lambda: blank
            room.after_showdown()
            self.assertEqual(room.phase, "shot")
            self.assertEqual(room.shot["reason"], "showdown")
            self.assertEqual(room.shot["shots"][0]["shooter"], loser)
            self.assertEqual(room.shot["shots"][0]["bullets"], 1)
            self.assertEqual(room.shot["shots"][0]["chambers"], loser_gun)
            self.assertFalse(room.shot["shots"][0]["hit"])
            self.assertEqual(room.after_shot(), "betting")
            self.assertEqual(room.hand_no, 2)
            self.assertEqual(room.scores, [0, 0])

    def test_call_loads_own_gun_and_showdown_with_equal_guns(self):
        room = new_room(seed=11)
        room.apply_action(0, "raise")
        h = room.hand
        self.assertEqual(h.bullets(0), 2)
        self.assertEqual(h.bullets(1), 1)
        room.apply_action(1, "call")
        self.assertEqual(h.bullets(0), 2)
        self.assertEqual(h.bullets(1), 2)
        self.assertEqual(len(set(h.guns[1])), 2)
        self.assertEqual(h.level(), 2)
        self.assertEqual(h.street, 1)
        self.assertEqual(len(h.board), 3)
        self.assertEqual(h.turn, 1)

        l1 = room.legal_for(1)
        self.assertTrue(l1["can_check"])
        self.assertFalse(l1["can_call"])
        self.assertEqual(l1["to_call"], 0)
        self.assertTrue(l1["can_raise"])
        self.assertEqual(l1["raise_to"], 3)
        self.assertEqual((l1["own"], l1["opp"], l1["level"]), (2, 2, 2))

        room.apply_action(1, "check")
        room.apply_action(0, "check")
        self.assertEqual(h.street, 2)
        self.assertEqual(len(h.board), 4)
        self.assertEqual(h.turn, 1)

        room.apply_action(1, "raise")
        self.assertEqual(h.bullets(1), 3)
        self.assertEqual(h.bullets(0), 2)
        room.apply_action(0, "call")
        self.assertEqual(h.bullets(0), 3)
        self.assertEqual(h.level(), 3)
        self.assertEqual(h.street, 3)
        self.assertEqual(len(h.board), 5)
        self.assertEqual(h.turn, 1)

        room.apply_action(1, "check")
        room.apply_action(0, "check")
        self.assertEqual(room.phase, "showdown")
        sd = room.showdown
        self.assertEqual(sd["reason"], "showdown")
        self.assertEqual(sd["bullets"], [3, 3])
        loser = sd["winner"] ^ 1 if not sd["tie"] else None
        if loser is not None:
            loser_gun = list(h.guns[loser])
            room._fired_chamber = lambda: loser_gun[0]
            room.after_showdown()
            shot = room.shot["shots"][0]
            self.assertEqual(shot["shooter"], loser)
            self.assertEqual(shot["bullets"], 3)
            self.assertEqual(shot["chambers"], loser_gun)
            self.assertTrue(shot["hit"])
            self.assertEqual(room.after_shot(), "gameover")
            self.assertEqual(room.gameover["winner"], sd["winner"])
            self.assertEqual(room.gameover["bullets"], 3)

    def test_raise_war_until_allin(self):
        room = new_room(seed=3)
        room.apply_action(0, "raise")
        h = room.hand
        self.assertEqual(h.bullets(0), 2)
        self.assertEqual(h.bullets(1), 1)
        self.assertEqual(h.level(), 2)
        self.assertEqual(h.turn, 1)
        self.assertEqual(len(set(h.guns[0])), 2)

        l1 = room.legal_for(1)
        self.assertEqual((l1["own"], l1["opp"], l1["level"]), (1, 2, 2))
        self.assertEqual(l1["to_call"], 1)
        self.assertTrue(l1["can_call"])
        self.assertEqual(l1["call_to"], 2)
        self.assertTrue(l1["can_raise"])
        self.assertEqual(l1["raise_to"], 3)
        self.assertTrue(l1["can_allin"])

        room.apply_action(1, "raise")
        self.assertEqual(h.bullets(1), 3)
        self.assertEqual(h.bullets(0), 2)
        self.assertEqual(h.turn, 0)

        l0 = room.legal_for(0)
        self.assertEqual((l0["own"], l0["opp"], l0["level"]), (2, 3, 3))
        self.assertEqual(l0["to_call"], 1)
        self.assertEqual(l0["call_to"], 3)
        self.assertEqual(l0["raise_to"], 4)

        room.apply_action(0, "raise")
        self.assertEqual(h.bullets(0), 4)
        room.apply_action(1, "raise")
        self.assertEqual(h.bullets(1), 5)
        self.assertEqual(h.level(), 5)

        l0 = room.legal_for(0)
        self.assertEqual((l0["own"], l0["opp"], l0["level"]), (4, 5, 5))
        self.assertEqual(l0["to_call"], 1)
        self.assertEqual(l0["call_to"], 5)
        self.assertFalse(l0["can_raise"])
        self.assertIsNone(l0["raise_to"])
        self.assertTrue(l0["can_allin"])

        # A raise at level 5 would load to 6: treated as all-in.
        room.apply_action(0, "raise")
        self.assertEqual(sorted(h.guns[0]), [0, 1, 2, 3, 4, 5])
        self.assertEqual(h.allin_by, 0)
        self.assertEqual(h.bullets(1), 5)
        self.assertEqual(h.turn, 1)
        self.assertEqual(room.phase, "betting")
        log_entry = [e for e in room.log if e["k"] == "act"][-1]
        self.assertEqual(log_entry["a"], "allin")
        self.assertEqual(log_entry["bullets"], 6)

        l1 = room.legal_for(1)
        self.assertTrue(l1["facing_allin"])
        self.assertEqual((l1["own"], l1["opp"]), (5, 6))
        self.assertTrue(l1["can_call"])
        self.assertEqual(l1["call_to"], 6)
        self.assertFalse(l1["can_check"])
        self.assertFalse(l1["can_raise"])
        self.assertIsNone(l1["raise_to"])
        self.assertFalse(l1["can_allin"])

        # Folding to the all-in fires seat 1's own 5/6 gun, not the 6/6 gun.
        gun1 = list(h.guns[1])
        room._fired_chamber = lambda: gun1[0]
        room.apply_action(1, "fold")
        self.assertEqual(room.phase, "shot")
        shot = room.shot["shots"][0]
        self.assertEqual(shot["shooter"], 1)
        self.assertEqual(shot["bullets"], 5)
        self.assertEqual(shot["chambers"], gun1)
        self.assertTrue(shot["hit"])
        self.assertEqual(room.after_shot(), "gameover")
        self.assertEqual(room.gameover["winner"], 0)
        self.assertEqual(room.gameover["bullets"], 5)
        self.assertEqual(room.scores, [1, 0])

    def test_allin_preflop_fold_shoots_own_single_bullet(self):
        room = new_room(seed=9)
        room.apply_action(0, "allin")
        h = room.hand
        self.assertEqual(room.phase, "betting")
        self.assertEqual(sorted(h.guns[0]), [0, 1, 2, 3, 4, 5])
        self.assertEqual(h.bullets(1), 1)
        self.assertEqual(h.allin_by, 0)
        self.assertEqual(h.turn, 1)
        self.assertEqual(h.level(), 6)

        s0 = room.state_for(0)
        self.assertEqual([g["bullets"] for g in s0["hand"]["guns"]], [6, 1])
        self.assertEqual(s0["hand"]["level"], 6)
        s1 = room.state_for(1)
        l1 = s1["hand"]["legal"]
        self.assertTrue(l1["facing_allin"])
        self.assertEqual((l1["own"], l1["opp"]), (1, 6))
        self.assertTrue(l1["can_call"])
        self.assertEqual(l1["call_to"], 6)

        # Miss: the all-in player's 6/6 gun never fires; seat 1 fires own 1/6.
        gun1 = list(h.guns[1])
        blank = next(c for c in range(6) if c not in gun1)
        room._fired_chamber = lambda: blank
        room.apply_action(1, "fold")
        self.assertEqual(room.phase, "shot")
        self.assertIsNone(room.showdown)
        shots = room.shot["shots"]
        self.assertEqual(len(shots), 1)
        shot = shots[0]
        self.assertEqual(room.shot["reason"], "fold")
        self.assertEqual(shot["shooter"], 1)
        self.assertEqual(shot["bullets"], 1)
        self.assertEqual(shot["chambers"], gun1)
        self.assertFalse(shot["hit"])
        self.assertIsNone(room.state_for(0)["hand"]["holes"][1])
        self.assertEqual(room.after_shot(), "betting")
        self.assertEqual(room.hand_no, 2)
        self.assertEqual(room.scores, [0, 0])
        self.assertEqual(room.hand.bullets(0), 1)
        self.assertEqual(room.hand.bullets(1), 1)
        self.assertEqual(room.phase_ends_at, None)

        # Hit: the same fold can still kill, but only at 1/6.
        room2 = new_room(seed=9)
        room2.apply_action(0, "allin")
        gun1 = list(room2.hand.guns[1])
        room2._fired_chamber = lambda: gun1[0]
        room2.apply_action(1, "fold")
        shot2 = room2.shot["shots"][0]
        self.assertEqual(shot2["bullets"], 1)
        self.assertTrue(shot2["hit"])
        self.assertEqual(room2.after_shot(), "gameover")
        self.assertEqual(room2.gameover["winner"], 0)
        self.assertEqual(room2.gameover["loser"], 1)
        self.assertEqual(room2.gameover["bullets"], 1)
        self.assertEqual(room2.scores, [1, 0])

    def test_allin_call_runs_out_board_and_loser_dies(self):
        room = new_room(seed=7)
        room.apply_action(0, "allin")
        room.apply_action(1, "call")
        h = room.hand
        self.assertEqual(room.phase, "showdown")
        self.assertEqual(len(h.board), 5)
        self.assertEqual(sorted(h.guns[0]), [0, 1, 2, 3, 4, 5])
        self.assertEqual(sorted(h.guns[1]), [0, 1, 2, 3, 4, 5])
        sd = room.showdown
        self.assertEqual(sd["reason"], "allin")
        self.assertEqual(sd["bullets"], [6, 6])
        self.assertFalse(sd["tie"])
        score0, label0, _ = game.evaluate_cards(h.holes[0] + h.board)
        score1, _, _ = game.evaluate_cards(h.holes[1] + h.board)
        expected_winner = 0 if score0 > score1 else 1
        self.assertEqual(sd["winner"], expected_winner)

        loser = expected_winner ^ 1
        room.after_showdown()
        self.assertEqual(room.phase, "shot")
        shot = room.shot["shots"][0]
        self.assertEqual(shot["shooter"], loser)
        self.assertEqual(shot["bullets"], 6)
        self.assertEqual(sorted(shot["chambers"]), [0, 1, 2, 3, 4, 5])
        self.assertTrue(shot["hit"])
        self.assertEqual(room.after_shot(), "gameover")
        self.assertEqual(room.gameover["winner"], expected_winner)
        self.assertEqual(room.gameover["bullets"], 6)
        expected_scores = [0, 0]
        expected_scores[expected_winner] = 1
        self.assertEqual(room.scores, expected_scores)

    def test_allin_from_raised_level(self):
        room = new_room(seed=13)
        room.apply_action(0, "raise")  # seat 0 gun -> 2
        room.apply_action(1, "raise")  # seat 1 gun -> 3
        room.apply_action(0, "raise")  # seat 0 gun -> 4
        room.apply_action(1, "raise")  # seat 1 gun -> 5
        h = room.hand
        self.assertEqual((h.bullets(0), h.bullets(1)), (4, 5))
        # seat 0 raising again would load to 6, so it is treated as all-in
        room.apply_action(0, "raise")
        self.assertEqual(sorted(h.guns[0]), [0, 1, 2, 3, 4, 5])
        self.assertEqual(h.allin_by, 0)
        self.assertEqual(h.turn, 1)
        log_entry = [e for e in room.log if e["k"] == "act"][-1]
        self.assertEqual(log_entry["a"], "allin")
        room.apply_action(1, "call")
        self.assertEqual(room.phase, "showdown")
        self.assertEqual(room.showdown["reason"], "allin")
        self.assertEqual(room.showdown["bullets"], [6, 6])
        self.assertEqual(len(h.board), 5)

    def test_illegal_actions(self):
        room = new_room(seed=2)
        with self.assertRaises(game.GameError):
            room.apply_action(1, "check")  # out of turn
        with self.assertRaises(game.GameError):
            room.apply_action(0, "call")  # nothing to call
        with self.assertRaises(game.GameError):
            room.apply_action(0, "bogus")
        room.apply_action(0, "raise")
        with self.assertRaises(game.GameError):
            room.apply_action(1, "check")  # facing a raise
        room.apply_action(1, "allin")
        with self.assertRaises(game.GameError):
            room.apply_action(0, "raise")  # facing all-in
        with self.assertRaises(game.GameError):
            room.apply_action(0, "allin")
        room.apply_action(0, "call")
        self.assertEqual(room.phase, "showdown")
        with self.assertRaises(game.GameError):
            room.apply_action(0, "fold")

    def test_hint_and_showdown_labels_on_flop(self):
        room = new_room(seed=21)
        room.apply_action(0, "raise")
        room.apply_action(1, "call")
        h = room.hand
        self.assertEqual(h.street, 1)
        _, label, _ = game.evaluate_cards(h.holes[0] + h.board)
        self.assertEqual(room.state_for(0)["hand"]["hint"]["label"], label)
        _, label1, _ = game.evaluate_cards(h.holes[1] + h.board)
        self.assertEqual(room.state_for(1)["hand"]["hint"]["label"], label1)

    def test_forfeit_during_hand(self):
        room = new_room(seed=4)
        room.forfeit(0)
        self.assertEqual(room.phase, "gameover")
        go = room.gameover
        self.assertEqual(go["reason"], "forfeit")
        self.assertEqual(go["winner"], 1)
        self.assertEqual(go["loser"], 0)
        self.assertEqual(go["bullets"], 0)
        self.assertEqual(room.scores, [0, 1])
        self.assertFalse(room.state_for(1)["gameover"]["can_rematch"])
        self.assertTrue(room.state_for(1)["players"][0]["gone"])
        with self.assertRaises(game.GameError):
            room.request_rematch(1)

    def test_forfeit_after_gameover_blocks_rematch(self):
        room = new_room(seed=5)
        force_fold_shot(room, seat=0, hit=True)
        room.after_shot()
        self.assertEqual(room.phase, "gameover")
        self.assertTrue(room.state_for(1)["gameover"]["can_rematch"])
        room.forfeit(0)
        self.assertEqual(room.phase, "gameover")
        self.assertFalse(room.state_for(1)["gameover"]["can_rematch"])

    def test_waiting_room_rules(self):
        room = game.Room("WAIT", rng=random.Random(1))
        p0 = room.add_player("甲", "t0")
        self.assertEqual(p0.seat, 0)
        with self.assertRaises(game.GameError):
            room.start_match()
        p1 = room.add_player("乙", "t1")
        self.assertEqual(p1.seat, 1)
        with self.assertRaises(game.GameError):
            room.add_player("丙", "t2")
        room.players[1].connected = False
        with self.assertRaises(game.GameError):
            room.start_match()
        room.players[1].connected = True
        room.start_match()
        self.assertEqual(room.phase, "betting")
        self.assertEqual(len(room.players), 2)
        self.assertEqual(room.player_by_token("t1").seat, 1)
        self.assertIsNone(room.player_by_token("nope"))


class TieAndOddsTest(unittest.TestCase):
    def _force_royal_tie(self, bullets=(1, 1), chambers=None):
        room = new_room(seed=31)
        h = room.hand
        h.holes = [["2c", "3d"], ["2d", "3c"]]
        h.board = ["As", "Ks", "Qs", "Js", "Ts"]
        h.street = 3
        if chambers is not None:
            h.guns = [list(chambers[0]), list(chambers[1])]
        else:
            h.guns = [list(range(bullets[0])), list(range(6 - bullets[1], 6))]
        room._begin_showdown()
        self.assertEqual(room.phase, "showdown")
        self.assertTrue(room.showdown["tie"])
        self.assertIsNone(room.showdown["winner"])
        return room

    def test_tie_both_miss_next_hand(self):
        room = self._force_royal_tie(bullets=(1, 1))  # guns [0] and [5]
        fired = iter([1, 0])
        room._fired_chamber = lambda: next(fired)
        room.after_showdown()
        self.assertEqual(room.phase, "shot")
        self.assertEqual(room.shot["reason"], "tie")
        shots = room.shot["shots"]
        self.assertEqual([s["shooter"] for s in shots], [0, 1])
        self.assertEqual([s["bullets"] for s in shots], [1, 1])
        self.assertEqual([s["chambers"] for s in shots], [[0], [5]])
        self.assertEqual([s["hit"] for s in shots], [False, False])
        self.assertEqual(room.after_shot(), "betting")
        self.assertEqual(room.hand_no, 2)
        self.assertEqual(room.scores, [0, 0])
        self.assertEqual(room.hand.bullets(0), 1)
        self.assertEqual(room.hand.bullets(1), 1)

    def test_tie_one_hit_other_wins(self):
        room = self._force_royal_tie(bullets=(3, 3))  # guns [0,1,2] and [3,4,5]
        fired = iter([1, 0])
        room._fired_chamber = lambda: next(fired)
        room.after_showdown()
        shots = room.shot["shots"]
        self.assertEqual([s["chambers"] for s in shots], [[0, 1, 2], [3, 4, 5]])
        self.assertEqual([s["hit"] for s in shots], [True, False])
        self.assertEqual(room.after_shot(), "gameover")
        go = room.gameover
        self.assertTrue(go["tie"])
        self.assertEqual(go["winner"], 1)
        self.assertEqual(go["loser"], 0)
        self.assertEqual(go["reason"], "shot")
        self.assertEqual(go["bullets"], 3)
        self.assertEqual(room.scores, [0, 1])

    def test_tie_at_six_bullets_is_draw(self):
        room = self._force_royal_tie(bullets=(6, 6))
        fired = iter([2, 3])
        room._fired_chamber = lambda: next(fired)
        room.after_showdown()
        shots = room.shot["shots"]
        self.assertEqual(len(shots), 2)
        self.assertEqual([s["hit"] for s in shots], [True, True])
        self.assertEqual(room.after_shot(), "gameover")
        go = room.gameover
        self.assertTrue(go["tie"])
        self.assertIsNone(go["winner"])
        self.assertIsNone(go["loser"])
        self.assertEqual(go["reason"], "draw")
        self.assertEqual(go["bullets"], 6)
        self.assertEqual(room.scores, [0, 0])
        self.assertTrue(room.state_for(0)["gameover"]["can_rematch"])
        room.request_rematch(0)
        room.request_rematch(1)
        self.assertEqual(room.phase, "betting")
        self.assertEqual(room.match_no, 2)

    def test_shot_probability_matches_bullet_count(self):
        room = game.Room("ODDS", rng=random.Random(12345))
        room.players[0] = game.Player(0, "甲", "x")

        class DummyHand:
            pass

        trials = 6000
        for bullets in range(1, 7):
            dummy = DummyHand()
            dummy.guns = [list(range(bullets)), []]
            room.hand = dummy
            hits = sum(1 for _ in range(trials) if room._make_shot(0, "test")["hit"])
            p = bullets / 6
            expected = trials * p
            tolerance = 5 * math.sqrt(trials * p * (1 - p)) + 1
            self.assertAlmostEqual(hits, expected, delta=tolerance,
                                   msg=f"bullets={bullets}")
            if bullets == 6:
                self.assertEqual(hits, trials)
            if bullets == 1:
                self.assertLess(hits, trials)


if __name__ == "__main__":
    unittest.main()
