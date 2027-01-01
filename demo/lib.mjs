// Small helpers shared by setup.mjs and demo.mjs.
//
// Keys never leave this machine: they are read at run time from the local
// `stellar` CLI key store (`stellar keys show <name>`), never written to disk.
import { execFileSync } from "node:child_process";
import {
  Address,
  authorizeEntry,
  Contract,
  hash,
  Keypair,
  nativeToScVal,
  Networks,
  Operation,
  rpc,
  scValToNative,
  StrKey,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";

export const NETWORK = "testnet";
export const RPC_URL = process.env.RPC_URL ?? "https://soroban-testnet.stellar.org";
export const PASSPHRASE = Networks.TESTNET;
export const EXPLORER = "https://stellar.expert/explorer/testnet";
export const server = new rpc.Server(RPC_URL);

// ---------- stellar CLI ----------

export function cli(args) {
  return execFileSync("stellar", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export function keypair(name) {
  return Keypair.fromSecret(cli(["keys", "show", name]));
}

// ---------- ScVal builders ----------

export const sym = (s) => xdr.ScVal.scvSymbol(s);
export const u32 = (n) => xdr.ScVal.scvU32(n);
export const u64 = (n) => xdr.ScVal.scvU64(BigInt(n));
export const i128 = (n) => nativeToScVal(BigInt(n), { type: "i128" });
export const addr = (s) => new Address(s).toScVal();
export const bytes = (b) => xdr.ScVal.scvBytes(Buffer.from(b));
export const vec = (items) => xdr.ScVal.scvVec(items);
export const none = () => xdr.ScVal.scvVoid();
export const str = (s) => xdr.ScVal.scvString(s);
export const enumVal = (name, ...fields) => vec([sym(name), ...fields]);

/** A `#[contracttype]` struct: a map with symbol keys sorted by name. */
export function struct(fields) {
  const keys = Object.keys(fields).sort();
  return xdr.ScVal.scvMap(keys.map((k) => new xdr.ScMapEntry({ key: sym(k), val: fields[k] })));
}

/** A map keyed by contract addresses (same length, so XDR order = host order). */
export function contractMap(entries) {
  const sorted = [...entries].sort(([a], [b]) => Buffer.compare(Buffer.from(addr(a).toXDR()), Buffer.from(addr(b).toXDR())));
  return xdr.ScVal.scvMap(sorted.map(([k, v]) => new xdr.ScMapEntry({ key: addr(k), val: v })));
}

/** Raw 32-byte ed25519 public key of a G... address. */
export const rawPub = (g) => StrKey.decodeEd25519PublicKey(g);

/** An OpenZeppelin `Signer::External(verifier, pubkey)`. */
export const externalSigner = (verifier, kp) => enumVal("External", addr(verifier), bytes(kp.rawPublicKey()));

// ---------- auth ----------

/**
 * Signs a smart-account auth entry the OpenZeppelin way: the signer signs
 * sha256(XDR(AuthDigestPreimage { account, context_rule_ids, signature_payload }))
 * and the credential carries `AuthPayload { context_rule_ids, signers }`.
 * The SDK computes `signature_payload` (for every credential version).
 */
export function signSmartAccountEntry(entry, { account, verifier, signer, ruleIds }, validUntil) {
  const ids = vec(ruleIds.map(u32));
  return authorizeEntry(
    entry,
    async (_preimage, signaturePayload) => {
      const digest = hash(
        Buffer.from(
          struct({ account: addr(account), context_rule_ids: ids, signature_payload: bytes(signaturePayload) }).toXDR(),
        ),
      );
      // signer null: a keyless rule, authorized by its policies alone.
      const signers = xdr.ScVal.scvMap(signer
        ? [new xdr.ScMapEntry({ key: externalSigner(verifier, signer), val: bytes(signer.sign(digest)) })]
        : []);
      return { signatureScVal: struct({ context_rule_ids: ids, signers }), address: account };
    },
    validUntil,
    PASSPHRASE,
    account,
  );
}

// ---------- invoking ----------

function credentialAddress(entry) {
  const c = entry.credentials;
  const inner = c.address ?? c.addressV2 ?? c.addressWithDelegates?.addressCredentials;
  return Address.fromScAddress(inner.address).toString();
}

export class Refused extends Error {
  constructor(message, sim) {
    super(message);
    this.sim = sim;
  }
}

/**
 * The contract error code behind a refusal. A policy that panics inside
 * `__check_auth` surfaces as `Error(Auth, InvalidAction)`; the real code is in
 * the diagnostic events of the simulation.
 */
export function errorCode(err) {
  const m = /Error\(Contract, #(\d+)\)/.exec(err?.message ?? "");
  if (m) return Number(m[1]);
  const events = JSON.stringify(err?.sim?.events ?? [], (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  const e = /"error":\{"contract":(\d+)\}/.exec(events);
  return e ? Number(e[1]) : null;
}

/** Read-only call: simulates and returns the decoded result. */
export async function view(source, contractId, method, args = []) {
  const account = await server.getAccount(source.publicKey());
  const tx = new TransactionBuilder(account, { fee: "100", networkPassphrase: PASSPHRASE })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Refused(sim.error);
  return scValToNative(sim.result.retval);
}

/**
 * Calls `contractId.method(args)` in a transaction paid by `source`.
 * - `smartAccount`: { account, verifier, signer, ruleIds } signs the smart account's auth.
 * - `signers`: G-account keypairs that sign their own auth entries.
 * `dryRun` stops after the enforcing simulation: nothing is sent.
 * Throws `Refused` if the (enforcing) simulation fails: nothing is sent then.
 */
export async function invoke(source, contractId, method, args, { smartAccount, signers = [], dryRun = false } = {}) {
  const build = async (op) =>
    new TransactionBuilder(await server.getAccount(source.publicKey()), {
      fee: "10000000",
      networkPassphrase: PASSPHRASE,
    })
      .addOperation(op)
      .setTimeout(120)
      .build();

  // 1. Recording simulation: learn which auth entries are needed.
  const draft = await build(new Contract(contractId).call(method, ...args));
  const sim1 = await server.simulateTransaction(draft);
  if (rpc.Api.isSimulationError(sim1)) throw new Refused(sim1.error);

  // 2. Sign each entry.
  const validUntil = (await server.getLatestLedger()).sequence + 100;
  const auth = [];
  for (const entry of sim1.result?.auth ?? []) {
    if (entry.credentials.type === "sorobanCredentialsSourceAccount") {
      auth.push(entry);
      continue;
    }
    const who = credentialAddress(entry);
    if (smartAccount && who === smartAccount.account) {
      auth.push(await signSmartAccountEntry(entry, smartAccount, validUntil));
      continue;
    }
    const kp = signers.find((k) => k.publicKey() === who);
    if (!kp) throw new Error(`no signer for auth entry of ${who}`);
    auth.push(await authorizeEntry(entry, kp, validUntil, PASSPHRASE));
  }

  // 3. Enforcing simulation with the signed entries: runs __check_auth and
  //    every policy's `enforce`. A policy refusal shows up here.
  const func = draft.operations[0].func;
  const signed = await build(Operation.invokeHostFunction({ func, auth }));
  const sim2 = await server.simulateTransaction(signed);
  if (rpc.Api.isSimulationError(sim2)) throw new Refused(sim2.error, sim2);
  if (dryRun) return { ok: true };

  // 4. Send and wait.
  const tx = rpc.assembleTransaction(signed, sim2).build();
  tx.sign(source);
  const sent = await server.sendTransaction(tx);
  if (sent.status === "ERROR") throw new Error(`send failed: ${JSON.stringify(sent.errorResult)}`);
  if (sent.status === "TRY_AGAIN_LATER") throw new Error("the network is busy and did not take the transaction: try again");
  // The transaction is valid for 120 s; past that it can no longer be included.
  const deadline = Date.now() + 150_000;
  while (Date.now() < deadline) {
    const res = await server.getTransaction(sent.hash);
    if (res.status === "SUCCESS") {
      return { hash: sent.hash, result: res.returnValue ? scValToNative(res.returnValue) : null, ledger: res.ledger };
    }
    if (res.status === "FAILED") throw new Error(`transaction ${sent.hash} failed`);
    await sleep(1500);
  }
  throw new Error(`transaction ${sent.hash} was not confirmed in time`);
}

/** Cuts a proposal reason to the contract's 140 bytes without splitting a character. */
export function fitMemo(text, max = 140) {
  let out = "", size = 0;
  for (const ch of String(text ?? "")) {
    size += Buffer.byteLength(ch);
    if (size > max) break;
    out += ch;
  }
  return out;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitForLedger(target) {
  for (;;) {
    const now = (await server.getLatestLedger()).sequence;
    if (now >= target) return now;
    process.stdout.write(`\r   ledger ${now} / ${target}   `);
    await sleep(2500);
  }
}

export const XLM = (n) => BigInt(Math.round(n * 1e7)); // stroops
