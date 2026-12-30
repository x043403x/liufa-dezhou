"""Pure game rules for Buckshot Hold'em (六发德州).

Texas Hold'em for 2 to 4 players, but every player owns a six-chamber revolver
and only ever fires their own gun. Each hand starts with one bullet in every
gun (the ante). A call loads your gun up to the highest count still in the
hand, a raise loads one more, all-in fills your gun to six. Folding, losing a
showdown or tying fires your own gun, so you risk exactly the bullets you
loaded yourself. A hit eliminates that player from the match; the match runs
until at most one player is left alive (nobody left = draw).
"""

from __future__ import annotations

import itertools
import random
import time
from collections import Counter

RANKS = "23456789TJQKA"
SUITS = "shdc"
RANK_VALUES = {r: i + 2 for i, r in enumerate(RANKS)}

_rng = random.SystemRandom()

GRACE_WAITING_SECONDS = 30
GRACE_GAME_SECONDS = 90
MAX_BULLETS = 6  # chambers per revolver, also the all-in level
MIN_PLAYERS = 2
MAX_PLAYERS = 4

SHOWDOWN_MS = 3800
SHOT_MS_BASE = 4600
SHOT_MS_EXTRA = 3300

RANK_NAMES = {14: "A", 13: "K", 12: "Q", 11: "J", 10: "10"}
STREET_NAMES = {1: "翻牌", 2: "转牌", 3: "河牌"}


def now_ms() -> int:
    return int(time.time() * 1000)


def shot_phase_ms(n_shots: int) -> int:
    return SHOT_MS_BASE + SHOT_MS_EXTRA * max(0, n_shots - 1)


class GameError(Exception):
    """Raised when a player attempts an illegal game action."""


# ---------------------------------------------------------------------------
# Cards & hand evaluation
# ---------------------------------------------------------------------------

def new_deck() -> list[str]:
    return [rank + suit for rank in RANKS for suit in SUITS]


def _parse(card: str) -> tuple[int, str]:
    return RANK_VALUES[card[0]], card[1]


def _straight_high(ranks_desc: list[int]) -> int | None:
    if len(set(ranks_desc)) != 5:
        return None
    if ranks_desc[0] - ranks_desc[4] == 4:
        return ranks_desc[0]
    if set(ranks_desc) == {14, 5, 4, 3, 2}:
        return 5
    return None


def _score5(cards) -> tuple[int, ...]:
    parsed = [_parse(c) for c in cards]
    ranks = sorted((v for v, _ in parsed), reverse=True)
    suits = [s for _, s in parsed]
    flush = len(set(suits)) == 1
    high = _straight_high(ranks)
    counts = Counter(ranks)
    groups = sorted(counts.items(), key=lambda kv: (kv[1], kv[0]), reverse=True)

    if high is not None and flush:
        return (9, high)
    if groups[0][1] == 4:
        return (8, groups[0][0], groups[1][0])
    if groups[0][1] == 3 and groups[1][1] == 2:
        return (7, groups[0][0], groups[1][0])
    if flush:
        return (6, *ranks)
    if high is not None:
        return (5, high)
    if groups[0][1] == 3:
        kickers = sorted((r for r in ranks if r != groups[0][0]), reverse=True)
        return (4, groups[0][0], *kickers)
    pairs = sorted((r for r, c in counts.items() if c == 2), reverse=True)
    if len(pairs) == 2:
        kicker = next(r for r in ranks if r not in pairs)
        return (3, pairs[0], pairs[1], kicker)
    if len(pairs) == 1:
        kickers = sorted((r for r in ranks if r != pairs[0]), reverse=True)
        return (2, pairs[0], *kickers)
    return (1, *ranks)


def _rname(value: int) -> str:
    return RANK_NAMES.get(value, str(value))


def hand_label(score: tuple[int, ...]) -> str:
    cat, tb = score[0], score[1:]
    if cat == 9:
        return "皇家同花顺" if tb[0] == 14 else f"同花顺 {_rname(tb[0])} 高"
    if cat == 8:
        return f"四条 {_rname(tb[0])}"
    if cat == 7:
        return f"葫芦 {_rname(tb[0])} 带 {_rname(tb[1])}"
    if cat == 6:
        return f"同花 {_rname(tb[0])} 高"
    if cat == 5:
        return f"顺子 {_rname(tb[0])} 高"
    if cat == 4:
        return f"三条 {_rname(tb[0])}"
    if cat == 3:
        return f"两对 {_rname(tb[0])}/{_rname(tb[1])}"
    if cat == 2:
        return f"一对 {_rname(tb[0])}"
    return f"高牌 {_rname(tb[0])}"


def evaluate_cards(cards) -> tuple[tuple[int, ...], str, list[str]]:
    """Return (score, label, best five cards) for 5 to 7 cards."""
    cards = list(cards)
    if len(cards) < 5:
        raise ValueError("need at least five cards")
    best_score = None
    best_combo = None
    for combo in itertools.combinations(cards, 5):
        score = _score5(combo)
        if best_score is None or score > best_score:
            best_score = score
            best_combo = combo
    return best_score, hand_label(best_score), list(best_combo)


# ---------------------------------------------------------------------------
# Game state
# ---------------------------------------------------------------------------

class Player:
    def __init__(self, seat: int, name: str, token: str):
        self.seat = seat
        self.name = name
        self.token = token
        self.connected = True
        self.gone = False
        self.disconnected_at: float | None = None


class Hand:
    def __init__(self, hand_no, button, deck, holes, seats, turn, rng):
        self.hand_no = hand_no
        self.button = button
        self.deck = deck
        self.holes = holes
        self.seats = list(seats)  # seats dealt into this hand (alive when it started)
        self.turn = turn
        self.board: list[str] = []
        self.street = 0
        # One revolver per seat; each gun starts with one bullet (the ante).
        # guns[seat] is the list of loaded chamber indices of that seat's gun.
        self.guns: list[list[int]] = [[rng.randrange(MAX_BULLETS)] for _ in holes]
        self.folded: set[int] = set()
        self.acted: set[int] = set()
        self.allin_by: int | None = None

    def bullets(self, seat: int) -> int:
        return len(self.guns[seat])

    def level(self) -> int:
        """Highest bet still in the hand: the bullet count a caller must load to."""
        live = [s for s in self.seats if s not in self.folded]
        if not live:
            return max((len(g) for g in self.guns), default=1)
        return max(len(self.guns[s]) for s in live)


class Room:
    def __init__(self, code: str, rng=None, max_players: int = 2):
        if max_players not in (MIN_PLAYERS, 3, MAX_PLAYERS):
            raise ValueError("max_players must be 2, 3 or 4")
        self.code = code
        self.rng = rng or _rng
        self.max_players = int(max_players)
        n = self.max_players
        self.players: list[Player | None] = [None] * n
        self.host_seat = 0
        self.phase = "waiting"
        self.seq = 0
        self.match_no = 0
        self.scores = [0] * n
        self.out = [False] * n  # eliminated from the current match (still seated)
        self.hand_no = 0
        self.hand: Hand | None = None
        self.showdown: dict | None = None
        self.shot: dict | None = None
        self.gameover: dict | None = None
        self.rematch_ready = [False] * n
        self.log: list[dict] = []
        self.phase_ends_at: int | None = None
        self.last_activity = time.time()
        self._fold_plan: tuple[str, int | None] | None = None
        self._showdown_scores: dict[int, tuple[int, ...]] = {}

    # -- helpers -----------------------------------------------------------

    def _touch(self):
        self.seq += 1
        self.last_activity = time.time()

    def _add_log(self, entry: dict):
        self.log.append(entry)
        if len(self.log) > 120:
            del self.log[: len(self.log) - 120]

    def _player_name(self, seat: int) -> str:
        p = self.players[seat]
        return p.name if p else f"座位 {seat + 1}"

    def _present_seats(self) -> list[int]:
        """Seats with a player who is still at the table (not gone)."""
        return [i for i, p in enumerate(self.players) if p is not None and not p.gone]

    def _seated_seats(self) -> list[int]:
        return [i for i, p in enumerate(self.players) if p is not None]

    def _alive_seats(self) -> list[int]:
        """Players still in the match: seated, not gone, not eliminated."""
        return [i for i, p in enumerate(self.players)
                if p is not None and not p.gone and not self.out[i]]

    def _can_rematch(self) -> bool:
        return len(self._present_seats()) >= 2

    def player_by_token(self, token: str) -> Player | None:
        for p in self.players:
            if p is not None and p.token == token:
                return p
        return None

    # -- lobby -------------------------------------------------------------

    def add_player(self, name: str, token: str) -> Player:
        if self.phase != "waiting":
            raise GameError("牌局已经开始，无法加入")
        seat = next((i for i, p in enumerate(self.players) if p is None), None)
        if seat is None:
            raise GameError(f"房间已满（最多 {self.max_players} 人）")
        p = Player(seat, name, token)
        self.players[seat] = p
        if self.players[self.host_seat] is None:
            self.host_seat = seat
        self._touch()
        return p

    def remove_player(self, seat: int):
        """Free a chair in the waiting room (guest left or timed out)."""
        if self.phase != "waiting":
            return
        if seat < 0 or seat >= self.max_players or self.players[seat] is None:
            return
        self.players[seat] = None
        if self.host_seat == seat:
            remaining = self._seated_seats()
            self.host_seat = remaining[0] if remaining else 0
        self._touch()

    def start_match(self):
        if self.phase != "waiting":
            raise GameError("牌局已经开始")
        seated = self._seated_seats()
        if len(seated) < MIN_PLAYERS:
            raise GameError("至少需要 2 名玩家才能开始")
        if any(not self.players[s].connected or self.players[s].gone for s in seated):
            raise GameError("等待所有玩家连接后再开始")
        self.match_no = 1
        self.scores = [0] * self.max_players
        self.out = [False] * self.max_players
        self.hand_no = 0
        self.log = []
        self.showdown = None
        self.shot = None
        self.gameover = None
        self.rematch_ready = [False] * self.max_players
        self._fold_plan = None
        self._showdown_scores = {}
        self._add_log({"k": "system", "text": "第 1 场开桌 · 祝你好运"})
        self._start_next_hand()

    def request_rematch(self, seat: int):
        if self.phase != "gameover":
            raise GameError("当前不能再来一局")
        if not self._can_rematch():
            raise GameError("其他玩家已离开，无法再来一局")
        p = self.players[seat]
        if p is None or p.gone:
            raise GameError("你已不在牌桌上")
        if self.rematch_ready[seat]:
            return
        self.rematch_ready[seat] = True
        self._add_log({"k": "rematch", "seat": seat})
        active = self._present_seats()
        if all(self.rematch_ready[i] for i in active):
            self._begin_rematch()
        else:
            self._touch()

    def _begin_rematch(self):
        self.match_no += 1
        self.hand_no = 0
        self.log = []
        self.rematch_ready = [False] * self.max_players
        self.out = [False] * self.max_players
        self.gameover = None
        self.showdown = None
        self.shot = None
        self._fold_plan = None
        self._showdown_scores = {}
        active = self._present_seats()
        score_txt = " : ".join(str(self.scores[i]) for i in active)
        self._add_log({
            "k": "system",
            "text": f"第 {self.match_no} 场开桌 · 累计比分 {score_txt}",
        })
        self._start_next_hand()

    # -- hand helpers ------------------------------------------------------

    def _in_hand_seats(self) -> list[int]:
        h = self.hand
        if h is None:
            return []
        return [s for s in h.seats
                if s not in h.folded and 0 <= s < self.max_players
                and self.players[s] is not None and not self.players[s].gone]

    def _next_in_hand_after(self, seat: int) -> int | None:
        active = self._in_hand_seats()
        if not active:
            return None
        for step in range(1, self.max_players + 1):
            cand = (seat + step) % self.max_players
            if cand in active:
                return cand
        return None

    def _next_unacted_after(self, seat: int) -> int | None:
        h = self.hand
        active = [s for s in self._in_hand_seats() if s not in h.acted]
        if not active:
            return None
        for step in range(1, self.max_players + 1):
            cand = (seat + step) % self.max_players
            if cand in active:
                return cand
        return None

    def _plan_after_fold(self, seat: int) -> tuple[str, int | None]:
        """What happens once the folder's gun has resolved (if the hand goes on)."""
        in_hand = self._in_hand_seats()
        if len(in_hand) <= 1:
            return ("hand_over", None)
        nxt = self._next_unacted_after(seat)
        if nxt is not None:
            return ("turn", nxt)
        return ("close", None)

    # -- hand lifecycle ----------------------------------------------------

    def _start_next_hand(self):
        first_hand = self.hand_no == 0 or self.hand is None
        previous_button = self.hand.button if self.hand is not None else None
        self.hand_no += 1
        self.showdown = None
        self.shot = None
        self.gameover = None
        self.phase_ends_at = None
        self._fold_plan = None
        self._showdown_scores = {}
        self.rematch_ready = [False] * self.max_players

        alive = self._alive_seats()
        if first_hand or previous_button is None:
            button = alive[0]
        else:
            # Rotate to the next surviving seat, even when the old button or
            # seats between players were eliminated in the previous hand.
            button = next(
                (cand for step in range(1, self.max_players + 1)
                 if (cand := (previous_button + step) % self.max_players) in alive),
                alive[0],
            )
        deck = new_deck()
        self.rng.shuffle(deck)
        holes: list[list[str] | None] = [None] * self.max_players
        for s in alive:
            holes[s] = [None, None]
        # Deal one card at a time, starting left of the button; button gets last.
        start = alive.index(button)
        order = alive[start + 1:] + alive[:start + 1]
        for i in range(2):
            for seat in order:
                holes[seat][i] = deck.pop()
        hand = Hand(self.hand_no, button, deck, holes, alive, button, self.rng)
        self.hand = hand
        self.phase = "betting"
        self._add_log({"k": "hand", "n": self.hand_no, "button": button})
        self._touch()

    def legal_for(self, seat: int) -> dict | None:
        h = self.hand
        if h is None or self.phase != "betting" or h.turn != seat:
            return None
        own = h.bullets(seat)
        others = [h.bullets(s) for s in self._in_hand_seats() if s != seat]
        opp = max(others) if others else 0
        if h.allin_by is not None:
            return {
                "facing_allin": True,
                "own": own,
                "opp": opp,
                "level": MAX_BULLETS,
                "to_call": 0,
                "can_check": False,
                "can_call": True,
                "call_to": MAX_BULLETS,
                "can_raise": False,
                "raise_to": None,
                "can_allin": False,
            }
        level = h.level()
        to_call = level - own
        raise_to = level + 1
        return {
            "facing_allin": False,
            "own": own,
            "opp": opp,
            "level": level,
            "to_call": to_call,
            "can_check": to_call == 0,
            "can_call": to_call > 0,
            "call_to": level,
            "can_raise": raise_to < MAX_BULLETS,
            "raise_to": raise_to if raise_to < MAX_BULLETS else None,
            "can_allin": own < MAX_BULLETS,
        }

    def _load_gun(self, seat: int, target: int) -> list[int]:
        """Load the seat's own gun up to `target` bullets; returns new chambers."""
        gun = self.hand.guns[seat]
        delta = min(MAX_BULLETS, target) - len(gun)
        if delta <= 0:
            return []
        empty = [c for c in range(MAX_BULLETS) if c not in gun]
        added = self.rng.sample(empty, min(delta, len(empty)))
        gun.extend(added)
        return added

    def _after_action(self, seat: int):
        nxt = self._next_unacted_after(seat)
        if nxt is None:
            self._close_street()
        else:
            self.hand.turn = nxt
            self._touch()

    def apply_action(self, seat: int, action: str):
        if self.phase != "betting":
            raise GameError("当前不在下注阶段")
        h = self.hand
        if h is None or h.turn != seat:
            raise GameError("还没轮到你行动")
        own = h.bullets(seat)

        if action == "fold":
            self._add_log({"k": "act", "seat": seat, "a": "fold", "bullets": own})
            h.folded.add(seat)
            self._fold_plan = self._plan_after_fold(seat)
            self.showdown = None
            self._start_shot("fold", [self._make_shot(seat, "fold")])
            return

        if h.allin_by is not None:
            if action == "call":
                self._load_gun(seat, MAX_BULLETS)
                h.acted.add(seat)
                self._add_log({"k": "act", "seat": seat, "a": "call",
                               "bullets": h.bullets(seat), "allin": True})
                self._after_action(seat)
                return
            raise GameError("面对全下只能跟注或弃牌")

        level = h.level()
        to_call = level - own

        if action == "check":
            if to_call != 0:
                raise GameError("面对加注不能过牌")
            h.acted.add(seat)
            self._add_log({"k": "act", "seat": seat, "a": "check"})
            self._after_action(seat)
            return

        if action == "call":
            if to_call <= 0:
                raise GameError("当前无需跟注")
            self._load_gun(seat, level)
            h.acted.add(seat)
            self._add_log({"k": "act", "seat": seat, "a": "call",
                           "bullets": h.bullets(seat), "allin": False})
            self._after_action(seat)
            return

        if action == "raise":
            target = level + 1
            if target >= MAX_BULLETS:
                self._do_allin(seat)
                return
            self._load_gun(seat, target)
            h.acted = {seat}
            h.turn = self._next_in_hand_after(seat)
            self._add_log({"k": "act", "seat": seat, "a": "raise",
                           "bullets": h.bullets(seat)})
            self._touch()
            return

        if action == "allin":
            if own >= MAX_BULLETS:
                raise GameError("你的左轮已经装满")
            self._do_allin(seat)
            return

        raise GameError("未知操作")

    def _do_allin(self, seat: int):
        h = self.hand
        self._load_gun(seat, MAX_BULLETS)
        h.allin_by = seat
        h.acted = {seat}
        h.turn = self._next_in_hand_after(seat)
        self._add_log({"k": "act", "seat": seat, "a": "allin", "bullets": h.bullets(seat)})
        self._touch()

    def _close_street(self):
        h = self.hand
        if h.street >= 3 or h.allin_by is not None:
            self._begin_showdown()
        else:
            self._advance_street()

    def _advance_street(self):
        h = self.hand
        h.street += 1
        count = 3 if h.street == 1 else 1
        cards = [h.deck.pop() for _ in range(count)]
        h.board.extend(cards)
        h.acted = set()
        nxt = self._next_in_hand_after(h.button)
        h.turn = nxt if nxt is not None else h.button
        self._add_log({"k": "street", "s": h.street, "cards": cards})
        self._touch()

    def _begin_showdown(self):
        h = self.hand
        was_allin = h.allin_by is not None
        h.turn = None
        h.acted = set()
        h.allin_by = None

        if len(h.board) < 3:
            cards = [h.deck.pop() for _ in range(3)]
            h.board.extend(cards)
            self._add_log({"k": "street", "s": 1, "cards": cards})
        if len(h.board) < 4:
            cards = [h.deck.pop()]
            h.board.extend(cards)
            self._add_log({"k": "street", "s": 2, "cards": cards})
        if len(h.board) < 5:
            cards = [h.deck.pop()]
            h.board.extend(cards)
            self._add_log({"k": "street", "s": 3, "cards": cards})
        h.street = 3

        in_hand = self._in_hand_seats()
        results = {s: evaluate_cards(list(h.holes[s]) + list(h.board)) for s in in_hand}
        self._showdown_scores = {s: r[0] for s, r in results.items()}
        if in_hand:
            best = max(self._showdown_scores.values())
            winners = [s for s in in_hand if self._showdown_scores[s] == best]
        else:
            winners = []
        tie = len(winners) > 1
        winner = winners[0] if len(winners) == 1 else None

        gun_counts = [h.bullets(i) for i in range(self.max_players)]
        holes = [list(h.holes[i]) if i in results else None for i in range(self.max_players)]
        hands = [{"seat": s, "label": results[s][1], "best5": results[s][2]} for s in in_hand]
        self.showdown = {
            "reason": "allin" if was_allin else "showdown",
            "holes": holes,
            "hands": hands,
            "winner": winner,
            "winners": winners,
            "tie": tie,
            "bullets": gun_counts,
        }
        self._add_log({
            "k": "showdown",
            "winner": winner,
            "winners": winners,
            "tie": tie,
            "hands": [{"seat": s, "label": results[s][1]} for s in in_hand],
            "bullets": gun_counts,
        })
        self.shot = None
        self.phase = "showdown"
        self.phase_ends_at = now_ms() + SHOWDOWN_MS
        self._touch()

    def _fired_chamber(self) -> int:
        return self.rng.randrange(MAX_BULLETS)

    def _make_shot(self, seat: int, reason: str) -> dict:
        chambers = list(self.hand.guns[seat])
        fired = self._fired_chamber()
        return {
            "shooter": seat,
            "name": self._player_name(seat),
            "bullets": len(chambers),
            "chambers": chambers,
            "fired": fired,
            "hit": fired in chambers,
        }

    def _start_shot(self, reason: str, shots: list[dict]):
        h = self.hand
        h.turn = None
        self.phase = "shot"
        self.shot = {"reason": reason, "shots": shots}
        self.phase_ends_at = now_ms() + shot_phase_ms(len(shots))
        for s in shots:
            self._add_log({"k": "shot", "seat": s["shooter"], "hit": s["hit"],
                           "bullets": s["bullets"], "reason": reason})
        self._touch()

    def after_showdown(self):
        """Called by the server when the showdown display timer expires."""
        if self.phase != "showdown" or self.showdown is None:
            return
        in_hand = [s for s in self._in_hand_seats() if not self.out[s]]
        scores = self._showdown_scores
        if not in_hand:
            self._settle_showdown([])
            return
        best = max(scores.get(s, ()) for s in in_hand)
        winners = [s for s in in_hand if scores.get(s) == best]
        if len(winners) > 1:
            shooters = list(in_hand)
            reason = "tie"
        else:
            w = winners[0]
            shooters = [s for s in in_hand if s != w]
            reason = "showdown"
        if not shooters:
            self._settle_showdown([])
            return
        shots = [self._make_shot(s, reason) for s in shooters]
        self._start_shot(reason, shots)

    def _settle_showdown(self, shots: list[dict]) -> str:
        alive = self._alive_seats()
        if not alive:
            return self._finish_match(None, "draw", False, shots, [])
        if len(alive) == 1:
            return self._finish_match(alive[0], "showdown", False, shots, [])
        self._start_next_hand()
        return "betting"

    def _finish_match(self, winner: int | None, kind: str, tie: bool,
                      shots: list[dict], losers: list[int]) -> str:
        if self.hand is not None:
            self.hand.turn = None
        self.phase = "gameover"
        self.phase_ends_at = None
        self.shot = None
        self._fold_plan = None
        if winner is not None:
            self.scores[winner] += 1
        loser = losers[0] if len(losers) == 1 else None
        if kind == "forfeit":
            reason = "forfeit"
        elif kind == "draw" or winner is None:
            reason = "draw"
        else:
            reason = "shot"
        self.gameover = {
            "winner": winner,
            "loser": loser,
            "losers": list(losers),
            "reason": reason,
            "kind": kind,
            "tie": bool(tie),
            "shots": shots,
            "bullets": shots[0]["bullets"] if shots else 0,
            "scores": list(self.scores),
            "hands_played": self.hand_no,
        }
        self.rematch_ready = [False] * self.max_players
        self._add_log({"k": "gameover", "winner": winner, "loser": loser,
                       "losers": list(losers), "kind": kind, "reason": reason, "tie": bool(tie)})
        self._touch()
        return "gameover"

    def after_shot(self) -> str:
        """Resolve the shot after its animation timer. Returns next phase."""
        if self.phase != "shot" or self.shot is None:
            return self.phase
        shots = self.shot["shots"]
        reason = self.shot["reason"]
        self.shot = None

        hits: list[int] = []
        for s in shots:
            if not s["hit"]:
                continue
            seat = s["shooter"]
            p = self.players[seat] if 0 <= seat < self.max_players else None
            if p is not None and not p.gone and not self.out[seat]:
                self.out[seat] = True
                hits.append(seat)
        alive = self._alive_seats()

        if reason == "fold":
            if len(alive) <= 1:
                return self._finish_match(alive[0] if alive else None, "fold", False, shots, hits)
            plan = self._fold_plan
            self._fold_plan = None
            if plan is None or plan[0] == "hand_over":
                self._start_next_hand()
                return "betting"
            self.phase = "betting"
            self.phase_ends_at = None
            if plan[0] == "turn":
                self.hand.turn = plan[1]
                self._touch()
            else:
                self._close_street()
            return self.phase

        if not alive:
            return self._finish_match(None, "draw", reason == "tie", shots, hits)
        if len(alive) == 1:
            return self._finish_match(alive[0], reason, reason == "tie", shots, hits)
        self._start_next_hand()
        return "betting"

    def forfeit(self, seat: int) -> str:
        """Handle a player abandoning the table (leave button or grace expired).

        In a heads-up match this ends the match; with 3-4 players the rest of
        the table carries on as long as at least two players remain alive.
        Returns the resulting phase so the server can re-arm timers.
        """
        if seat < 0 or seat >= self.max_players:
            return self.phase
        if self.phase == "waiting":
            self.remove_player(seat)
            return self.phase
        p = self.players[seat]
        if p is None:
            return self.phase
        if self.phase == "gameover":
            p.gone = True
            p.connected = False
            self.rematch_ready[seat] = False
            self._add_log({"k": "system", "text": f"{p.name} 离开了牌桌"})
            active = self._present_seats()
            if len(active) >= 2 and all(self.rematch_ready[i] for i in active):
                self._begin_rematch()
            else:
                self._touch()
            return self.phase

        p.gone = True
        p.connected = False
        self.rematch_ready[seat] = False
        self._add_log({"k": "system", "text": f"{p.name} 离开了牌桌"})
        alive = self._alive_seats()
        if len(alive) <= 1:
            return self._finish_match(alive[0] if alive else None, "forfeit", False, [], [seat])

        if self.phase == "betting" and self.hand is not None:
            h = self.hand
            if seat in h.seats and seat not in h.folded:
                h.folded.add(seat)
            if h.allin_by == seat:
                h.allin_by = None
            if len(self._in_hand_seats()) <= 1:
                self._start_next_hand()
                return self.phase
            if h.turn == seat:
                plan = self._plan_after_fold(seat)
                self._fold_plan = None
                if plan[0] == "turn":
                    h.turn = plan[1]
                    self._touch()
                else:
                    self._close_street()
            else:
                self._touch()
            return self.phase
        self._touch()
        return self.phase

    # -- serialization -----------------------------------------------------

    def state_for(self, seat: int, server_now: int | None = None) -> dict:
        now = server_now if server_now is not None else now_ms()
        n = self.max_players
        players_out = []
        for i in range(n):
            p = self.players[i]
            if p is None:
                players_out.append(None)
            else:
                players_out.append({
                    "seat": i,
                    "name": p.name,
                    "connected": bool(p.connected and not p.gone),
                    "gone": bool(p.gone),
                    "is_host": i == self.host_seat,
                    "rematch_ready": bool(self.rematch_ready[i]) if self.phase == "gameover" else False,
                    "offline_since": (
                        int(p.disconnected_at * 1000)
                        if (not p.connected and p.disconnected_at and not p.gone)
                        else None
                    ),
                    "out": bool(self.out[i]),
                })

        hand_out = None
        if self.hand is not None and self.phase != "waiting":
            h = self.hand
            holes: list[list[str] | None] = [None] * n
            if 0 <= seat < n and h.holes[seat] is not None:
                holes[seat] = list(h.holes[seat])
            if self.showdown is not None:
                sd_holes = self.showdown.get("holes") or []
                for i in range(min(n, len(sd_holes))):
                    if sd_holes[i] is not None:
                        holes[i] = list(sd_holes[i])
            hint = None
            if len(h.board) >= 3 and 0 <= seat < n and h.holes[seat] is not None:
                _, label, _ = evaluate_cards(list(h.holes[seat]) + list(h.board))
                hint = {"label": label}
            hand_out = {
                "hand_no": h.hand_no,
                "button": h.button,
                "street": h.street,
                "board": list(h.board),
                "level": h.level(),
                "guns": [
                    {"seat": i, "bullets": len(g), "chambers": list(g)}
                    for i, g in enumerate(h.guns)
                ],
                "turn": h.turn if self.phase == "betting" else None,
                "holes": holes,
                "hint": hint,
                "allin_by": h.allin_by,
                "folded": sorted(h.folded),
                "legal": self.legal_for(seat) if self.phase == "betting" else None,
            }

        gameover_out = None
        if self.phase == "gameover" and self.gameover is not None:
            gameover_out = dict(self.gameover)
            gameover_out["can_rematch"] = self._can_rematch()

        seated = self._seated_seats()
        return {
            "room": self.code,
            "you": seat,
            "phase": self.phase,
            "seq": self.seq,
            "server_now": now,
            "phase_ends_at": self.phase_ends_at,
            "match_no": self.match_no,
            "hand_no": self.hand_no,
            "max_players": n,
            "scores": list(self.scores),
            "host_seat": self.host_seat,
            "grace_seconds": (GRACE_WAITING_SECONDS if self.phase == "waiting"
                              else GRACE_GAME_SECONDS),
            "players": players_out,
            "can_start": (
                self.phase == "waiting"
                and len(seated) >= MIN_PLAYERS
                and all(self.players[s].connected and not self.players[s].gone for s in seated)
            ),
            "hand": hand_out,
            "showdown": self.showdown if self.phase in ("showdown", "shot", "gameover") else None,
            "shot": self.shot if self.phase == "shot" else None,
            "gameover": gameover_out,
            "log": list(self.log),
        }
