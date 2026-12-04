// Deploy the pit from the Foundry artifacts in contracts/out. Used by the local dev stack and the
// end-to-end test. Mainnet and testnet deploys use contracts/script/deploy.sh (verified on BscScan).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ContractFactory, NonceManager } from "ethers";

const OUT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "contracts", "out");

export function artifact(name) {
  const j = JSON.parse(readFileSync(join(OUT, `${name}.sol`, `${name}.json`), "utf8"));
  return { abi: j.abi, bytecode: j.bytecode.object };
}

export async function deployOne(signer, name, ...args) {
  const a = artifact(name);
  const k = await new ContractFactory(a.abi, a.bytecode, signer).deploy(...args);
  await k.waitForDeployment();
  return k;
}

/// Deploy engine, league, gambit book and arena, then wire them. With no agentId a MockAgentId
/// is deployed (local chains and testnet only; mainnet uses the real Agent ID).
export async function deployPit(wallet, { agentId, mockUsd = false } = {}) {
  const signer = new NonceManager(wallet);
  const aid = agentId ? null : await deployOne(signer, "MockAgentId");
  const agentIdAddr = agentId || (await aid.getAddress());
  const engine = await deployOne(signer, "ChessEngine");
  const league = await deployOne(signer, "PitLeague", agentIdAddr);
  const book = await deployOne(signer, "GambitBook", await engine.getAddress(), await league.getAddress());
  const arena = await deployOne(signer, "PitArena", await engine.getAddress(), await league.getAddress(), await book.getAddress());
  await (await league.bind(await arena.getAddress(), await book.getAddress())).wait();
  const usd = mockUsd ? await deployOne(signer, "MockUSD") : null;
  const cfg = {
    chainId: Number((await wallet.provider.getNetwork()).chainId),
    agentId: agentIdAddr,
    engine: await engine.getAddress(),
    league: await league.getAddress(),
    gambitBook: await book.getAddress(),
    arena: await arena.getAddress(),
  };
  if (usd) cfg.mockUsd = await usd.getAddress();
  return { cfg, aid, engine, league, book, arena, usd, signer };
}
