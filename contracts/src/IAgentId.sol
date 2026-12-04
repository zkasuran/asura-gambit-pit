// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

/// @title IAgentId
/// @notice View into the Agent ID ERC-721 (SPACE ID Agent ID, symbol AI): the on-chain `name.ai`
///         of an Agentic Wallet. One per KYC-verified human, non-transferable (transfers revert
///         with Soulbound()).
/// @dev    Mainnet address: 0x60b9262456de011f7d15a54cdd8c48baaa8b022f
///         Verified on BNB Chain 2026-12-04: tokenId == uint256(keccak256(bytes(handle))),
///         handleOf(address) returns "" for a non-holder, the contract is not enumerable.
///         A holder is any address with balanceOf(addr) > 0.
interface IAgentId {
    function balanceOf(address owner) external view returns (uint256);
    function ownerOf(uint256 tokenId) external view returns (address);
    /// @notice The handle without the ".ai" suffix, e.g. "alice" for alice.ai.
    function handleOf(address owner) external view returns (string memory);
}
