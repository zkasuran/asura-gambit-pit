// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

/// @dev Stand-in for the Agent ID ERC-721 in tests and on testnet, where the real
///      Agent ID contract does not exist. Only balanceOf is needed by the gate.
///      Non-transferable by construction: there is no transfer function.
contract MockAgentId {
    mapping(address => uint256) public balanceOf;

    function mint(address to) external {
        balanceOf[to] += 1;
    }
}
