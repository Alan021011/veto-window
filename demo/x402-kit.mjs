// Official x402 (v2, scheme "exact") payments from a smart account that carries
// Veto Window. Shared by demo/x402.mjs (Node) and docs/try.html (browser).
//
// The client, the seller's server and the wire format are the official
// @x402/core and @x402/stellar packages. One piece is ours, and has to be:
//
//   The stock facilitator refuses a payment whose simulation emits any contract
//   event other than the token's `transfer`. Policies of a smart account emit
//   their own (Veto Window: small_payment_allowed / executed; OpenZeppelin:
//   the spending limit), so a stock facilitator answers
//   `invalid_exact_stellar_payload_event_not_transfer`.
//
//   PolicyAwareFacilitator extends the official class and leaves out of that
//   one check the events of policy contracts it was told to trust. Everything
//   else (one transfer, right payer, recipient, amount, asset, expiry, no
//   sub-invocations, fee ceiling) is the official code. So for now a seller has
//   to run, or use, a facilitator with this change.
import { Address, xdr } from "@stellar/stellar-sdk";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import { x402Facilitator } from "@x402/core/facilitator";
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { x402ResourceServer } from "@x402/core/server";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme as ClientScheme } from "@x402/stellar/exact/client";
import { ExactStellarScheme as FacilitatorScheme } from "@x402/stellar/exact/facilitator";
import { ExactStellarScheme as ServerScheme } from "@x402/stellar/exact/server";

export const X402_NETWORK = "stellar:testnet";

export class PolicyAwareFacilitator extends FacilitatorScheme {
  /** `policies`: contract addresses whose own events are expected in a payment. */
  constructor(signers, options, policies) {
    super(signers, options);
    this.policies = new Set(policies);
  }

  validateSimulationEvents(events, ...expected) {
    const rest = events.filter(({ event }) => {
      if (event.type.name !== "contract" || !event.contractId) return true;
      return !this.policies.has(Address.fromScAddress(xdr.ScAddress.scAddressTypeContract(event.contractId)).toString());
    });
    return super.validateSimulationEvents(rest, ...expected);
  }
}

/**
 * A seller that charges per call. `products`: { path: { price, what, data } }
 * with the price in stroops of `asset`. `handle(path, paymentHeader)` answers
 * { status, headers, body } and works over HTTP or inside a page.
 */
export async function createSeller({ products, asset, payTo, facilitatorSecret, policies, rpcUrl }) {
  const facilitator = new x402Facilitator().register(X402_NETWORK,
    new PolicyAwareFacilitator([createEd25519Signer(facilitatorSecret, X402_NETWORK)], { rpcConfig: { url: rpcUrl }, maxTransactionFeeStroops: 2_000_000 }, policies));
  const server = new x402ResourceServer({
    verify: (p, r) => facilitator.verify(p, r),
    settle: (p, r) => facilitator.settle(p, r),
    getSupported: async () => facilitator.getSupported(),
  }).register(X402_NETWORK, new ServerScheme());
  await server.initialize();

  async function handle(path, paymentHeader) {
    const product = products[path];
    if (!product) return { status: 404, headers: {}, body: { error: "no such resource" } };
    const requirements = await server.buildPaymentRequirements({
      scheme: "exact", network: X402_NETWORK, payTo, maxTimeoutSeconds: 60,
      price: { amount: String(product.price), asset },
    });
    const refuse = async (error) => {
      const required = await server.createPaymentRequiredResponse(requirements,
        { url: path, description: product.what, mimeType: "application/json" }, error);
      return { status: 402, headers: { "PAYMENT-REQUIRED": encodePaymentRequiredHeader(required) }, body: { error } };
    };
    if (!paymentHeader) return refuse("Payment required");
    let payload;
    try {
      payload = decodePaymentSignatureHeader(paymentHeader);
    } catch {
      return refuse("unreadable payment");
    }
    const match = server.findMatchingRequirements(requirements, payload);
    if (!match) return refuse("the payment is for something else");
    const verified = await server.verifyPayment(payload, match);
    if (!verified.isValid) return refuse(verified.invalidReason ?? "payment not valid");
    const settled = await server.settlePayment(payload, match);
    if (!settled.success) return refuse(settled.errorReason ?? "payment not settled");
    return { status: 200, headers: { "PAYMENT-RESPONSE": encodePaymentResponseHeader(settled) }, body: product.data };
  }
  return { handle };
}

/**
 * The buyer's side. `authorizeEntry(entry, validUntilLedger)` signs for the
 * smart account; the package has a hook for it, for contract accounts.
 */
export function createBuyer({ account, asset, authorizeEntry, rpcUrl, maxAmount }) {
  const signer = {
    address: account,
    signAuthEntry: () => { throw new Error("a smart account signs through authorizeEntry"); },
    authorizeEntry: (entry, _signer, validUntil) => authorizeEntry(entry, validUntil),
  };
  // The package caps payments of assets it does not know; ours is set here.
  // The limits that count are the ones in the contracts.
  const client = new x402Client().register(X402_NETWORK, new ClientScheme(signer, { url: rpcUrl }));
  client.setSpendControls({ allowedAssets: [{ network: X402_NETWORK, asset, maxAmountPerPayment: String(maxAmount) }] });
  const http = new x402HTTPClient(client);
  return {
    /** What a 402 answer asks for. */
    read: (getHeader) => http.getPaymentRequiredResponse(getHeader),
    /** Signs the payment (nothing is sent) and returns the request headers. */
    pay: async (required) => http.encodePaymentSignatureHeader(await client.createPaymentPayload(required)),
    /** The settlement in a 200 answer: { success, transaction, payer }. */
    receipt: (getHeader) => http.getPaymentSettleResponse(getHeader),
  };
}
