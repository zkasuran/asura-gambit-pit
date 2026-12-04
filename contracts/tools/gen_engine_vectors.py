#!/usr/bin/env python3
"""Differential test vectors for ChessEngine.sol and web/lib/chess.js, decided by python-chess.

Writes contracts/test/vectors/engine.json with:
  perft     well-known positions with python-chess perft counts
  legality  positions with the full sorted list of legal moves (exhaustive check)
  games     random complete games with the final state and the game-over reason
  overrun   games that keep moving after an automatic end (must be rejected)

Encoding (shared with ChessEngine.sol):
  board  64 nibbles, square s at bits [4s, 4s+3]; white P1 N2 B3 R4 Q5 K6, black = white | 8
  meta   bit0 side (1 = black), bits1-4 castling K=1 Q=2 k=4 q=8, bits8-15 ep square (0 none),
         bits16-31 halfmove clock, bits48-53 white king, bits56-61 black king
  move   from | to << 6 | promo << 12 (promo = python-chess piece type 2..5)
"""
import json
import os
import random
import sys

try:
    import chess
except ImportError:
    sys.exit("python-chess missing: pip install chess==1.11.2")

CODE = {"P": 1, "N": 2, "B": 3, "R": 4, "Q": 5, "K": 6,
        "p": 9, "n": 10, "b": 11, "r": 12, "q": 13, "k": 14}

PERFT = [
    ("start", chess.STARTING_FEN, 3),
    ("kiwipete", "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1", 2),
    ("pos3", "8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1", 3),
    ("pos4", "r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1", 2),
    ("pos5", "rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8", 2),
    ("pos6", "r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP1QPPP/R4RK1 w - - 0 10", 2),
]

# Hand-picked edge cases for the exhaustive legality check.
EDGE = [
    ("castle both ways", "r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1"),
    ("castle through check", "r3k2r/8/8/8/8/8/5r2/R3K2R w KQkq - 0 1"),
    ("castle out of check", "r3k2r/8/8/8/4r3/8/8/R3K2R w KQkq - 0 1"),
    ("queenside b-file attacked only", "r3k2r/8/8/8/8/8/1r6/R3K2R w KQkq - 0 1"),
    ("black castles", "r3k2r/8/8/8/8/8/8/R3K2R b KQkq - 0 1"),
    ("en passant legal", "rnbqkbnr/ppp1p1pp/8/3pPp2/8/8/PPPP1PPP/RNBQKBNR w KQkq f6 0 3"),
    ("en passant pinned on rank", "8/8/8/KPp4r/8/8/8/6k1 w - c6 0 1"),
    ("en passant evades check", "8/8/8/2pP4/3K4/8/8/7k w - c6 0 1"),
    ("promotions with capture", "1r2k3/P7/8/8/8/8/6p1/4K2R w K - 0 1"),
    ("black promotes", "4k3/8/8/8/8/8/p6p/R3K3 b Q - 0 1"),
    ("double check", "4k3/8/8/8/8/5n2/8/r3K3 w - - 0 1"),
    ("pinned knight", "4k3/4r3/8/8/8/8/4N3/4K3 w - - 0 1"),
    ("stalemate", "7k/5Q2/6K1/8/8/8/8/8 b - - 0 1"),
    ("checkmate", "4R1k1/5ppp/8/8/8/8/8/6K1 b - - 0 1"),
    ("back rank threat", "6k1/5ppp/8/8/8/8/8/4R1K1 b - - 0 1"),
]


def encode(board):
    v = 0
    for s in range(64):
        pc = board.piece_at(s)
        if pc:
            v |= CODE[pc.symbol()] << (4 * s)
    cr = board.castling_rights
    rights = ((1 if cr & chess.BB_H1 else 0) | (2 if cr & chess.BB_A1 else 0)
              | (4 if cr & chess.BB_H8 else 0) | (8 if cr & chess.BB_A8 else 0))
    ep = board.ep_square or 0
    meta = ((0 if board.turn == chess.WHITE else 1) | (rights << 1) | (ep << 8)
            | (board.halfmove_clock << 16) | (board.king(chess.WHITE) << 48)
            | (board.king(chess.BLACK) << 56))
    return "0x%064x" % v, "0x%x" % meta


def enc_move(mv):
    return mv.from_square | (mv.to_square << 6) | ((mv.promotion or 0) << 12)


def perft(board, depth):
    if depth == 0:
        return 1
    n = 0
    for mv in board.legal_moves:
        board.push(mv)
        n += perft(board, depth - 1)
        board.pop()
    return n


def repetitions(board):
    """Occurrences of the current position in the game, counting itself."""
    key = board._transposition_key()
    count_all = 1
    count_since_zero = 1
    stack = []
    zero_seen = False
    while board.move_stack:
        mv = board.pop()
        stack.append(mv)
        zeroing_next = board.is_zeroing(mv)
        if zeroing_next:
            zero_seen = True
        if board._transposition_key() == key:
            count_all += 1
            if not zero_seen:
                count_since_zero += 1
    while stack:
        board.push(stack.pop())
    assert count_all == count_since_zero, "repetition window assumption broken"
    return count_all


def final_state(board):
    w = board.has_insufficient_material(chess.WHITE)
    b = board.has_insufficient_material(chess.BLACK)
    bb, meta = encode(board)
    return {
        "board": bb,
        "meta": meta,
        "inCheck": board.is_check(),
        "hasLegalMove": any(True for _ in board.legal_moves),
        "insufficientWhite": w,
        "insufficientBlack": b,
        "repetitions": repetitions(board),
    }


def pick(board, rng, style):
    moves = list(board.legal_moves)
    if style == "uniform":
        return rng.choice(moves)
    # aggressive: prefer mates, then checks and captures, so more games end in checkmate
    for mv in moves:
        board.push(mv)
        mate = board.is_checkmate()
        board.pop()
        if mate:
            return mv
    strong = [m for m in moves if board.is_capture(m) or board.gives_check(m) or m.promotion]
    if strong and rng.random() < 0.7:
        return rng.choice(strong)
    return rng.choice(moves)


def play(rng, style, max_plies):
    board = chess.Board()
    while not board.is_game_over(claim_draw=False) and len(board.move_stack) < max_plies:
        board.push(pick(board, rng, style))
    return board


def reason(board):
    out = board.outcome(claim_draw=False)
    return out.termination.name.lower() if out else "ongoing"


def main():
    rng = random.Random(20261204)
    out = {"perft": [], "legality": [], "games": [], "overrun": []}

    for name, fen, depth in PERFT:
        board = chess.Board(fen)
        bb, meta = encode(board)
        out["perft"].append({"name": name, "fen": fen, "board": bb, "meta": meta,
                             "counts": [perft(board, d) for d in range(1, depth + 1)]})

    legality = [(n, chess.Board(f)) for n, f in EDGE] + [(n, chess.Board(f)) for n, f, _ in PERFT]

    # Random complete games, kept until each ending is represented.
    want = {"checkmate": 14, "stalemate": 6, "insufficient_material": 10,
            "seventyfive_moves": 5, "fivefold_repetition": 4, "ongoing": 8}
    have = {k: 0 for k in want}
    tries = 0
    while any(have[k] < want[k] for k in want) and tries < 4000:
        tries += 1
        style = "aggressive" if tries % 2 else "uniform"
        cap = rng.randint(6, 90) if have["ongoing"] < want["ongoing"] and tries % 7 == 0 else 2000
        board = play(rng, style, cap)
        why = reason(board)
        if why not in want or have[why] >= want[why]:
            continue
        have[why] += 1
        moves = "0x" + "".join("%04x" % enc_move(m) for m in board.move_stack)
        game = {"reason": why, "plies": len(board.move_stack), "moves": moves}
        game.update(final_state(board))
        out["games"].append(game)
        # sample interesting mid-game positions for the exhaustive legality check
        replay = chess.Board()
        for i, mv in enumerate(board.move_stack):
            interesting = (replay.ep_square is not None or replay.is_check()
                           or any(replay.is_castling(m) for m in replay.legal_moves)
                           or any(m.promotion for m in replay.legal_moves))
            if interesting and rng.random() < 0.08 and len(legality) < 80:
                legality.append(("%s game ply %d" % (why, i), replay.copy()))
            replay.push(mv)

    for name, board in legality:
        bb, meta = encode(board)
        out["legality"].append({"name": name, "fen": board.fen(), "board": bb, "meta": meta,
                                "moves": sorted(enc_move(m) for m in board.legal_moves)})

    # Overrun: append a legal move after an automatic end. The engine must refuse it.
    for g in out["games"]:
        if g["reason"] in ("seventyfive_moves", "insufficient_material") and len(out["overrun"]) < 6:
            board = chess.Board()
            for i in range(g["plies"]):
                h = g["moves"][2 + 4 * i: 6 + 4 * i]
                v = int(h, 16)
                board.push(chess.Move(v & 63, (v >> 6) & 63, (v >> 12) or None))
            extra = next(iter(board.legal_moves), None)
            if extra is None:
                continue
            out["overrun"].append({"reason": g["reason"], "plies": g["plies"],
                                   "moves": g["moves"] + "%04x" % enc_move(extra)})

    out["counts"] = {k: len(out[k]) for k in ("perft", "legality", "games", "overrun")}
    here = os.path.dirname(os.path.abspath(__file__))
    path = os.path.join(here, "..", "test", "vectors", "engine.json")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        json.dump(out, f, indent=1)
    print("perft positions:", len(out["perft"]))
    print("legality positions:", len(out["legality"]))
    print("games:", len(out["games"]), have, "tries", tries)
    print("total game plies:", sum(g["plies"] for g in out["games"]))
    print("overrun cases:", len(out["overrun"]))


if __name__ == "__main__":
    main()
