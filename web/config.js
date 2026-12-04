// Filled by contracts/script/deploy.sh after the BNB Chain deploy. When the relay serves the app
// (node agent/relay.js) it replaces this file with the live deployment and its own RPC proxy.
// While the addresses are null the trainer, puzzles and docs work and the on-chain views say so.
window.CHESS_CONFIG = {
  chainId: 56,
  rpc: "https://bsc-dataseed.bnbchain.org",
  agentId: "0x60b9262456de011f7d15a54cdd8c48baaa8b022f",
  engine: null,
  league: null,
  gambitBook: null,
  arena: null,
  ladder: null,
  relay: null,
  puzzles: 8
};
