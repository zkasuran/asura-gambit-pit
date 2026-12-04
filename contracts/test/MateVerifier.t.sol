// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {MateVerifierV1} from "../src/MateVerifierV1.sol";
import {Vectors} from "./Vectors.sol";

/// @notice Differential test: the on-chain verifier must agree with python-chess on
///         every legal move of every curated position, plus a set of illegal moves.
contract MateVerifierTest {
    MateVerifierV1 internal v;

    error Mismatch(uint256 index, bool got, bool want);

    function setUp() public {
        v = new MateVerifierV1();
    }

    function testVectorsMatchPythonChess() public view {
        Vectors.V[] memory vs = Vectors.all();
        for (uint256 i = 0; i < vs.length; i++) {
            bool got = v.isMate([vs[i].b0, vs[i].b1], vs[i].from, vs[i].to, vs[i].promo, vs[i].whiteToMove);
            if (got != vs[i].expected) revert Mismatch(i, got, vs[i].expected);
        }
    }
}
