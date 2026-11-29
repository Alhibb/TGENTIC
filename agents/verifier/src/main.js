// Remote verifier service — env-wired entrypoint.
//   VERIFIER_KEY        the operator's key — its identity on the quorum
//   RPC_URL             the operator's own chain read — independent of the gate
//   POLICY_ADDRESS      the quorum's contract — attestations only for this policy
//   USDG_ADDRESS        the payment asset verified inside contexts
//   FACILITATORS        optional csv — if set, tally payments must come from one
//   PORT                default 8790
import { createPublicClient, http, getAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createServer } from "./app.js";

const env = process.env;
const need = (k) => { if (!env[k]) { console.error(`Missing ${k}.`); process.exit(1); } return env[k]; };

const account = privateKeyToAccount(need("VERIFIER_KEY"));
const chain = {
  id: Number(env.CHAIN_ID ?? 4663),
  name: "robinhood",
  nativeCurrency: { name: "USDG", symbol: "USDG", decimals: 18 },
  rpcUrls: { default: { http: [env.RPC_URL ?? "https://rpc.mainnet.chain.robinhood.com"] } },
};
const publicClient = createPublicClient({ chain, transport: http(chain.rpcUrls.default.http[0]) });
const policy = getAddress(need("POLICY_ADDRESS"));
const usdg = getAddress(env.USDG_ADDRESS ?? "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168");
const facilitators = new Set((env.FACILITATORS || "").split(",").map((a) => a.trim().toLowerCase()).filter(Boolean));

const port = Number(env.PORT ?? 8790);
createServer({ account, publicClient, policy, usdg, facilitators }).listen(port, () => {
  console.log(`remote verifier ${account.address} on :${port} — attest for policy ${policy}`);
});
