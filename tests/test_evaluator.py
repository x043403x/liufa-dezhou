import unittest

import game


def ev(*cards):
    return game.evaluate_cards(list(cards))


class EvaluatorTest(unittest.TestCase):
    def test_royal_flush(self):
        score, label, best = ev("As", "Ks", "Qs", "Js", "Ts", "2d", "3c")
        self.assertEqual(label, "皇家同花顺")
        self.assertEqual(score[0], 9)
        self.assertEqual(sorted(best), sorted(["As", "Ks", "Qs", "Js", "Ts"]))

    def test_straight_flush_beats_quads(self):
        sf, _, _ = ev("9h", "8h", "7h", "6h", "5h", "Ad", "Ac")
        quads, _, _ = ev("Ah", "Ad", "Ac", "As", "Kh", "2d", "3c")
        self.assertEqual(sf[0], 9)
        self.assertEqual(quads[0], 8)
        self.assertGreater(sf, quads)
        self.assertEqual(game.hand_label(sf), "同花顺 9 高")
        self.assertEqual(game.hand_label(quads), "四条 A")

    def test_wheel_straight(self):
        wheel, label, best = ev("As", "2d", "3c", "4h", "5s", "Kd", "Qc")
        six_high, _, _ = ev("2s", "3d", "4c", "5h", "6s", "Kd", "Qc")
        self.assertEqual(wheel[0], 5)
        self.assertEqual(label, "顺子 5 高")
        self.assertGreater(six_high, wheel)
        self.assertEqual(sorted(best), sorted(["As", "2d", "3c", "4h", "5s"]))

    def test_ace_high_straight(self):
        _, label, _ = ev("As", "Kd", "Qc", "Jh", "Ts", "2d", "3c")
        self.assertEqual(label, "顺子 A 高")

    def test_full_house_from_seven(self):
        score, label, best = ev("As", "Ah", "Ad", "Kc", "Kh", "2d", "7s")
        self.assertEqual(score[0], 7)
        self.assertEqual(label, "葫芦 A 带 K")
        self.assertEqual(sorted(best), sorted(["As", "Ah", "Ad", "Kc", "Kh"]))

    def test_full_house_ordering(self):
        aces_full, _, _ = ev("As", "Ah", "Ad", "Kc", "Kh", "2d", "3s")
        kings_full, _, _ = ev("Ks", "Kh", "Kd", "Ac", "Ah", "2d", "3s")
        self.assertGreater(aces_full, kings_full)

    def test_flush_picks_top_five(self):
        score, label, best = ev("Ah", "Kh", "9h", "6h", "4h", "3h", "2c")
        self.assertEqual(score[0], 6)
        self.assertEqual(label, "同花 A 高")
        hearts = sorted(c for c in best if c[1] == "h")
        self.assertEqual(hearts, sorted(["Ah", "Kh", "9h", "6h", "4h"]))
        self.assertTrue(all(c[1] == "h" for c in best))

    def test_flush_beats_straight(self):
        flush, _, _ = ev("Ah", "Kh", "9h", "6h", "4h", "3h", "2c")
        straight, _, _ = ev("As", "Kd", "Qc", "Jh", "Ts", "2d", "3c")
        self.assertGreater(flush, straight)

    def test_two_pair_kickers(self):
        a, _, _ = ev("As", "Ad", "Kc", "Kh", "Qs", "2d", "3c")
        b, _, _ = ev("Ah", "Ac", "Kd", "Ks", "Js", "2d", "3c")
        self.assertEqual(a[0], 3)
        self.assertGreater(a, b)
        self.assertEqual(game.hand_label(a), "两对 A/K")

    def test_pair_kickers(self):
        a, _, _ = ev("As", "Ad", "Kc", "Qh", "9s", "2d", "3c")
        b, _, _ = ev("Ah", "Ac", "Kd", "Qh", "8s", "2d", "3c")
        self.assertGreater(a, b)
        self.assertEqual(game.hand_label(a), "一对 A")

    def test_trips_kickers(self):
        a, _, _ = ev("7s", "7d", "7c", "As", "Kh", "2d", "3c")
        b, _, _ = ev("7h", "7c", "7d", "As", "Qh", "2d", "3c")
        self.assertGreater(a, b)
        self.assertEqual(game.hand_label(a), "三条 7")

    def test_high_card(self):
        score, label, _ = ev("As", "Kd", "9c", "7h", "5s", "3d", "2c")
        self.assertEqual(score[0], 1)
        self.assertEqual(label, "高牌 A")

    def test_board_plays_tie(self):
        a, la, _ = ev("2c", "3d", "As", "Ks", "Qs", "Js", "Ts")
        b, lb, _ = ev("4c", "5d", "As", "Ks", "Qs", "Js", "Ts")
        self.assertEqual(a, b)
        self.assertEqual(la, "皇家同花顺")
        self.assertEqual(lb, "皇家同花顺")

    def test_straight_flush_from_seven_with_extra_cards(self):
        score, label, best = ev("5s", "6s", "7s", "8s", "9s", "Ts", "Ad")
        self.assertEqual(score[0], 9)
        self.assertEqual(label, "同花顺 10 高")
        self.assertEqual(sorted(best), sorted(["6s", "7s", "8s", "9s", "Ts"]))

    def test_six_card_flop_hint(self):
        # 2 hole + 4 board = 6 cards
        score, label, best = ev("As", "Ah", "Ad", "Kc", "Kh", "2d")
        self.assertEqual(score[0], 7)
        self.assertEqual(len(best), 5)

    def test_too_few_cards(self):
        with self.assertRaises(ValueError):
            game.evaluate_cards(["As", "Ks"])


if __name__ == "__main__":
    unittest.main()
