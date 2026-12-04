// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

/// @dev Stand-in for the Agent ID ERC-721 on local chains and testnet, where the real contract
///      does not exist. Mirrors the mainnet behaviour the pit relies on: one token per address,
///      tokenId = keccak256(handle), handleOf / ownerOf / balanceOf, and every transfer or
///      approval reverts with Soulbound().
contract MockAgentId {
    string public constant name = "SPACE ID Agent ID (mock)";
    string public constant symbol = "AI";

    mapping(address => uint256) public balanceOf;
    mapping(uint256 => address) private _owners;
    mapping(address => string) private _handles;
    uint256 private _auto;

    event Transfer(address indexed from, address indexed to, uint256 indexed tokenId);

    error Soulbound();
    error HandleTaken();
    error AlreadyHolder();
    error NoSuchToken();

    /// @notice Claim `handle` for `to`. One per address, one per handle.
    function register(address to, string memory handle) public returns (uint256 id) {
        if (balanceOf[to] != 0) revert AlreadyHolder();
        id = uint256(keccak256(bytes(handle)));
        if (_owners[id] != address(0)) revert HandleTaken();
        _owners[id] = to;
        _handles[to] = handle;
        balanceOf[to] = 1;
        emit Transfer(address(0), to, id);
    }

    /// @notice Back-compatible helper used by older tests: claims an automatic handle.
    function mint(address to) external returns (uint256) {
        return register(to, string.concat("agent", _digits(++_auto)));
    }

    function handleOf(address owner) external view returns (string memory) {
        return _handles[owner];
    }

    function ownerOf(uint256 id) external view returns (address o) {
        o = _owners[id];
        if (o == address(0)) revert NoSuchToken();
    }

    function ownerOfHandle(string calldata handle) external view returns (address) {
        return _owners[uint256(keccak256(bytes(handle)))];
    }

    function transferFrom(address, address, uint256) external pure {
        revert Soulbound();
    }

    function approve(address, uint256) external pure {
        revert Soulbound();
    }

    function _digits(uint256 v) private pure returns (string memory) {
        bytes memory b = new bytes(3);
        b[0] = bytes1(uint8(48 + (v / 100) % 10));
        b[1] = bytes1(uint8(48 + (v / 10) % 10));
        b[2] = bytes1(uint8(48 + v % 10));
        return string(b);
    }
}
