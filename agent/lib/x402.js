// x402 v2 for the pit's paid agent services, settled on BNB Chain.
//
// Merchant side: build a PaymentRequired, read a PAYMENT-SIGNATURE, verify and settle through a
// facilitator. Two facilitators are supported:
//   - "b402": Binance's x402 facilitator on BNB Smart Chain (gas sponsored), POST {base}/verify and
//     {base}/settle. Optional partner-API signing with X-Tesla-* RSA-SHA256 headers.
//   - "local": a self-hosted facilitator that verifies EIP-3009 TransferWithAuthorization locally
//     and submits it from the relayer key. Works with USD1 and U on BNB Chain and MockUSD locally.
// Client side: x402Fetch() pays with a local key (agents in tests) or hands the requirements to
// the Agentic Wallet (`baw x402-payment preview` / `sign`), where the user confirms the payment.
import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import { Contract, Signature, TypedDataEncoder, Wallet, getAddress, hexlify, randomBytes, verifyTypedData } from "ethers";

export const X402_VERSION = 2;

export const BSC_ASSETS = {
  USD1: { address: "0x8d0D000Ee44948FC98c9B98A4FA4921476f08B0d", name: "World Liberty Financial USD", version: "1", decimals: 18, method: "eip3009" },
  U: { address: "0xcE24439F2D9C6a2289F741120FE202248B666666", name: "United Stables", version: "1", decimals: 18, method: "eip3009" },
  USDT: { address: "0x55d398326f99059fF775485246999027B3197955", name: "Tether USD", version: "1", decimals: 18, method: "permit2" },
};

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
export const unb64 = (s) => JSON.parse(Buffer.from(String(s), "base64").toString("utf8"));

/// One accepts[] entry per asset. `amount` is in atomic units (18 decimals for these assets).
export function paymentRequired({ url, description, chainId, payTo, amount, assets, maxTimeoutSeconds = 120 }) {
  return {
    x402Version: X402_VERSION,
    error: "PAYMENT-SIGNATURE header is required",
    resource: { url, description, mimeType: "application/json", serviceName: "Asura Gambit Pit", tags: ["chess", "agents"] },
    accepts: assets.map((a) => ({
      scheme: "exact",
      network: `eip155:${chainId}`,
      amount: String(amount),
      asset: a.address,
      payTo,
      maxTimeoutSeconds,
      extra: { name: a.name, version: a.version, assetTransferMethod: a.method },
    })),
  };
}

export function sendPaymentRequired(res, pr) {
  res.writeHead(402, {
    "content-type": "application/json",
    "PAYMENT-REQUIRED": b64(pr),
    "access-control-expose-headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE",
  });
  res.end(JSON.stringify(pr));
}

/// Find the accepts[] entry the client chose; every field must match what we offered.
export function matchRequirement(pr, payload) {
  const a = payload && payload.accepted;
  if (!a) return null;
  return (
    pr.accepts.find(
      (r) =>
        r.scheme === a.scheme &&
        r.network === a.network &&
        r.amount === String(a.amount) &&
        r.asset.toLowerCase() === String(a.asset).toLowerCase() &&
        r.payTo.toLowerCase() === String(a.payTo).toLowerCase(),
    ) || null
  );
}

// ---------------------------------------------------------------- EIP-3009 (local facilitator)

const TWA = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
};
const TOKEN_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function authorizationState(address,bytes32) view returns (bool)",
  "function transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)",
];

function domainOf(req) {
  return { name: req.extra.name, version: req.extra.version, chainId: Number(req.network.split(":")[1]), verifyingContract: req.asset };
}

export class LocalFacilitator {
  /// @param provider ethers provider for the chain; @param signer wallet that pays gas to settle
  constructor({ provider, signer }) {
    this.provider = provider;
    this.signer = signer;
  }

  async verify(payload, req) {
    try {
      const { signature, authorization: au } = payload.payload || {};
      if (!signature || !au) return { isValid: false, invalidReason: "invalid_payload" };
      if ((req.extra || {}).assetTransferMethod !== "eip3009") return { isValid: false, invalidReason: "unsupported_scheme" };
      const payer = getAddress(au.from);
      if (getAddress(au.to) !== getAddress(req.payTo)) return { isValid: false, invalidReason: "invalid_payee", payer };
      if (BigInt(au.value) !== BigInt(req.amount)) return { isValid: false, invalidReason: "invalid_amount", payer };
      const now = BigInt((await this.provider.getBlock("latest")).timestamp);
      if (BigInt(au.validAfter) >= now) return { isValid: false, invalidReason: "not_yet_valid", payer };
      if (BigInt(au.validBefore) <= now + 5n) return { isValid: false, invalidReason: "expired", payer };
      const signer = verifyTypedData(domainOf(req), TWA, au, signature);
      if (getAddress(signer) !== payer) return { isValid: false, invalidReason: "invalid_signature", payer };
      const token = new Contract(req.asset, TOKEN_ABI, this.provider);
      if (await token.authorizationState(payer, au.nonce)) return { isValid: false, invalidReason: "nonce_used", payer };
      if ((await token.balanceOf(payer)) < BigInt(au.value)) return { isValid: false, invalidReason: "insufficient_funds", payer };
      return { isValid: true, payer };
    } catch (e) {
      return { isValid: false, invalidReason: "invalid_payload", invalidMessage: String(e.message || e) };
    }
  }

  async settle(payload, req) {
    const v = await this.verify(payload, req);
    const network = req.network;
    if (!v.isValid) return { success: false, errorReason: v.invalidReason, payer: v.payer || "", transaction: "", network };
    const { signature, authorization: au } = payload.payload;
    const sig = Signature.from(signature);
    const token = new Contract(req.asset, TOKEN_ABI, this.signer);
    const tx = await token.transferWithAuthorization(au.from, au.to, au.value, au.validAfter, au.validBefore, au.nonce, sig.v, sig.r, sig.s);
    const rc = await tx.wait();
    if (!rc || rc.status !== 1) return { success: false, errorReason: "transaction_failed", payer: v.payer, transaction: tx.hash, network };
    return { success: true, payer: v.payer, transaction: tx.hash, network, amount: String(au.value) };
  }
}

// ---------------------------------------------------------------- remote facilitator (B402)

export class RemoteFacilitator {
  /// @param base e.g. https://<b402-host>/papi/v2/b402
  /// @param auth optional { clientId, apiKey, pemPath } for partner-API request signing
  constructor({ base, auth }) {
    this.base = base.replace(/\/$/, "");
    this.auth = auth || null;
    this.pem = auth && auth.pemPath ? readFileSync(auth.pemPath, "utf8") : null;
  }

  headers(body) {
    const h = { "content-type": "application/json" };
    if (!this.auth) return h;
    const ts = String(Date.now());
    const s = createSign("RSA-SHA256");
    s.update(body + ts);
    h["X-Tesla-ClientId"] = this.auth.clientId;
    h["X-Tesla-SignAccessToken"] = this.auth.apiKey;
    h["X-Tesla-Timestamp"] = ts;
    h["X-Tesla-Signature"] = s.sign(this.pem, "base64");
    return h;
  }

  async call(path, payload, req) {
    const body = JSON.stringify({ x402Version: X402_VERSION, paymentPayload: payload, paymentRequirements: req });
    const r = await fetch(this.base + path, { method: "POST", headers: this.headers(body), body, signal: AbortSignal.timeout(20000) });
    const j = await r.json().catch(() => ({}));
    // some gateways wrap the result as { code, data }
    return j && typeof j === "object" && "data" in j && j.data && typeof j.data === "object" ? j.data : j;
  }

  verify(payload, req) {
    return this.call("/verify", payload, req);
  }

  settle(payload, req) {
    return this.call("/settle", payload, req);
  }
}

// ---------------------------------------------------------------- merchant flow

const inFlight = new Map(); // payer:nonce -> expiry (ms): one authorization buys one service

/// The authorization nonce a payment payload spends, as `payer:nonce`, or null.
function authorizationKey(payload) {
  const au = payload && payload.payload && payload.payload.authorization;
  if (!au || !au.from || !au.nonce) return null;
  return `${String(au.from).toLowerCase()}:${String(au.nonce).toLowerCase()}`;
}

/// Settle through the facilitator and turn any failure (a revert, a timeout) into a result.
async function settleSafely(facilitator, payload, chosen) {
  try {
    const s = await facilitator.settle(payload, chosen);
    return s && s.success ? s : { success: false, errorReason: (s && s.errorReason) || "unknown" };
  } catch (e) {
    return { success: false, errorReason: String(e.shortMessage || e.message || e).slice(0, 200) };
  }
}

/// Gate a request behind an x402 payment. `work(payer, settlement, requirement)` produces the resource.
/// Ordering follows the spec's default flow (verify, run, settle) unless settleFirst is set (for
/// side effects that cost the merchant, such as relaying a transaction). An authorization is held
/// for one request at a time and spent by it, so it never buys a second service: a concurrent or
/// repeated request with the same authorization gets a 402.
export async function withPayment(req, res, { pr, facilitator, settleFirst = false, precheck, work }) {
  if (precheck) {
    try {
      await precheck();
    } catch (e) {
      res.writeHead(e.status || 400, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: String(e.message || e), paid: false }));
    }
  }
  const header = req.headers["payment-signature"];
  if (!header) return sendPaymentRequired(res, pr);
  let payload;
  try {
    payload = unb64(header);
  } catch {
    return sendPaymentRequired(res, { ...pr, error: "PAYMENT-SIGNATURE is not valid base64 JSON" });
  }
  const chosen = matchRequirement(pr, payload);
  if (!chosen) return sendPaymentRequired(res, { ...pr, error: "the accepted requirement does not match this resource" });
  const key = authorizationKey(payload);
  if (!key) return sendPaymentRequired(res, { ...pr, error: "payment invalid: no authorization" });
  const now = Date.now();
  for (const [k, until] of inFlight) if (until < now) inFlight.delete(k);
  if (inFlight.has(key)) return sendPaymentRequired(res, { ...pr, error: "this authorization is already in use" });
  inFlight.set(key, now + 15 * 60 * 1000);
  let spent = false;
  try {
    let v;
    try {
      v = await facilitator.verify(payload, chosen);
    } catch (e) {
      v = { isValid: false, invalidReason: String(e.message || e).slice(0, 200) };
    }
    if (!v || !v.isValid) return sendPaymentRequired(res, { ...pr, error: `payment invalid: ${(v && v.invalidReason) || "unknown"}` });
    let settlement = null;
    if (settleFirst) {
      settlement = await settleSafely(facilitator, payload, chosen);
      if (!settlement.success) return sendPaymentRequired(res, { ...pr, error: `settlement failed: ${settlement.errorReason}` });
      spent = true;
    }
    let out;
    try {
      out = await work(v.payer, settlement, chosen);
    } catch (e) {
      res.writeHead(e.status || 400, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: String(e.message || e), paid: !!settlement, ...(e.refund ? { refund: e.refund } : {}) }));
    }
    if (!settleFirst) {
      settlement = await settleSafely(facilitator, payload, chosen);
      if (!settlement.success) return sendPaymentRequired(res, { ...pr, error: `settlement failed: ${settlement.errorReason}` });
      spent = true;
    }
    res.writeHead(200, {
      "content-type": "application/json",
      "PAYMENT-RESPONSE": b64(settlement),
      "access-control-expose-headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE",
    });
    res.end(JSON.stringify(out));
  } finally {
    // a spent authorization stays held until it expires; an unspent one can be presented again
    if (!spent) inFlight.delete(key);
  }
}

// ---------------------------------------------------------------- client

/// Sign an x402 "exact" EIP-3009 payment with a local key. Agents with an Agentic Wallet use
/// `baw x402-payment preview` and `sign` instead, where the user confirms every payment.
export async function signExactPayment(wallet, pr, choose = (a) => a[0], nowSec = Math.floor(Date.now() / 1000)) {
  const req = choose(pr.accepts.filter((a) => (a.extra || {}).assetTransferMethod === "eip3009"));
  if (!req) throw new Error("no EIP-3009 option offered");
  const now = nowSec;
  const authorization = {
    from: wallet.address,
    to: req.payTo,
    value: req.amount,
    validAfter: String(now - 600),
    validBefore: String(now + (req.maxTimeoutSeconds || 120) + 600),
    nonce: hexlify(randomBytes(32)),
  };
  const signature = await wallet.signTypedData(domainOf(req), TWA, authorization);
  return { x402Version: X402_VERSION, resource: pr.resource, accepted: req, payload: { signature, authorization } };
}

/// fetch() that pays once when the server answers 402. `pay(pr)` returns a PaymentPayload.
export async function x402Fetch(url, init, pay) {
  const first = await fetch(url, init);
  if (first.status !== 402) return { response: first, paid: null };
  const header = first.headers.get("payment-required");
  const pr = header ? unb64(header) : await first.json();
  const payload = await pay(pr);
  const headers = { ...(init && init.headers), "PAYMENT-SIGNATURE": b64(payload) };
  const second = await fetch(url, { ...init, headers });
  const resp = second.headers.get("payment-response");
  return { response: second, paid: resp ? unb64(resp) : null, requirements: pr };
}

/// The Agentic Wallet commands a user's agent runs to pay. The wallet shows the amount, token,
/// payee and balance, and the user must confirm before `sign`.
export function bawX402Commands(pr) {
  return {
    preview: `baw x402-payment preview --paymentRequirements '${b64(pr)}' --json`,
    sign: "baw x402-payment sign --paymentId <paymentId from preview> --selectedIndex <option index> --json",
  };
}

export { TWA as TRANSFER_WITH_AUTHORIZATION_TYPES, Wallet, TypedDataEncoder };
