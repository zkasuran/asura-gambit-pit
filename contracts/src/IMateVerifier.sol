// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

/// @title IMateVerifier
/// @notice Verifies, fully on-chain, that a single move delivers checkmate from a given position.
///
/// Board encoding: 64 squares packed into two bytes32 words, one byte per square.
///   square index 0 = a1, 1 = b1, ... 7 = h1, 8 = a2, ... 63 = h8.
///   board[0] holds squares 0..31 (byte 0 = square 0), board[1] holds squares 32..63.
/// Piece codes (per square byte):
///   0 empty.
///   White: 1 pawn, 2 knight, 3 bishop, 4 rook, 5 queen, 6 king.
///   Black: 9 pawn, 10 knight, 11 bishop, 12 rook, 13 queen, 14 king (white code + 8).
interface IMateVerifier {
    /// @param board       the position, encoded as above.
    /// @param from        source square 0..63.
    /// @param to          target square 0..63.
    /// @param promo       promotion piece code (0 when the move is not a promotion).
    /// @param whiteToMove true when it is white's move (the side that plays the mating move).
    /// @return true iff the move is legal for the side to move AND the resulting position is checkmate.
    function isMate(
        bytes32[2] calldata board,
        uint8 from,
        uint8 to,
        uint8 promo,
        bool whiteToMove
    ) external pure returns (bool);
}
