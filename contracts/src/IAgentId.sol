// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

/// @title IAgentId
/// @notice Minimal view into the Agent ID ERC-721 (SPACE ID Agent ID, symbol AI),
///         a non-transferable, one-per-KYC-human identity on BNB Chain.
/// @dev    Mainnet address: 0x60b9262456de011f7d15a54cdd8c48baaa8b022f
///         A holder is any address with balanceOf(addr) > 0.
interface IAgentId {
    function balanceOf(address owner) external view returns (uint256);
}
