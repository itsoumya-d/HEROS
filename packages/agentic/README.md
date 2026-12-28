# @soumyadebnath1619/agentic

`@soumyadebnath1619/agentic` is the first HEROS web SDK surface: an explicit action registry that lets an app expose safe, authenticated, auditable actions to AI agents.

It does not try to make any UI magically clickable. Developers declare the actions they want agents to use, attach schemas and safety policy, and expose a deterministic JSON manifest plus an execute endpoint.

## Install

```bash
npm install @soumyadebnath1619/agentic
```

Create a starter site:

```bash
npx @soumyadebnath1619/agentic init my-agentic-site
```

Check the local environment:

```bash
npx @soumyadebnath1619/agentic doctor
```

For repository development, use the local workspace:

```bash
npm install file:packages/agentic
node packages/agentic/bin/heros-agentic.mjs doctor
```

## Import

```js
import { createAgenticApp, createFileReceiptStore } from "@soumyadebnath1619/agentic";
```

Type declarations are included with the package.

## Minimal Server

```js
const heros = createAgenticApp({
  name: "shop",
  version: "0.1.0",
  receiptStore: createFileReceiptStore({ path: ".heros/receipts.json" }),
  authorize: ({ context }) => context.apiKey === process.env.AGENT_API_KEY
    ? { principal: "agent:shop", scopes: ["cart:write"] }
    : false
});

heros.action({
  name: "cart.add_item",
  title: "Add item",
  description: "Add a catalog item to a shopping cart.",
  inputSchema: {
    type: "object",
    required: ["sku", "quantity"],
    additionalProperties: false,
    properties: {
      sku: {
        type: "string",
        minLength: 3,
        maxLength: 32,
        pattern: "^[A-Z0-9-]+$",
        safeText: true
      },
      quantity: {
        type: "integer",
        minimum: 1,
        maximum: 10
      }
    }
  },
  authRequired: true,
  annotations: {
    idempotent: true
  },
  handler: async ({ input, auth }) => {
    return {
      added: true,
      sku: input.sku,
      quantity: input.quantity,
      principal: auth.principal
    };
  }
});
```

Expose `heros.manifest()` from a discovery route, then call `heros.execute()` from your action route.

```js
app.get("/heros/manifest", (req, res) => {
  res.json(heros.manifest());
});

app.post("/heros/actions", async (req, res) => {
  const response = await heros.execute({
    name: req.body.name,
    input: req.body.input,
    context: {
      apiKey: req.headers.authorization?.replace("Bearer ", "")
    },
    idempotencyKey: req.body.idempotencyKey,
    approvalRequestId: req.body.approvalRequestId
  });
  res.json(response);
});
```

## Manifest

`manifest()` returns a machine-readable, MCP-compatible tool surface:

- app name, version, and protocol version
- one tool per registered action
- JSON input schema for each action
- annotations for read-only, destructive, idempotent, and decision-required behavior

## Execute

`execute()` accepts structured JSON and always returns a deterministic JSON shape.

Successful actions return:

```json
{
  "ok": true,
  "action": "cart.add_item",
  "result": {},
  "receipt": {},
  "_idempotent": false
}
```

Failures return:

```json
{
  "ok": false,
  "error_code": "INVALID_INPUT",
  "error": "Input does not match the action schema.",
  "retryable": false
}
```

## Auth

Set `authRequired: true` on protected actions. The app-level `authorize` callback receives the action, input, and request context. Return `false` to deny, `true` to allow, or `{ principal, scopes }` to attach an auditable caller identity.

## Approval

Set `approvalRequired: true` when an action needs a human decision before execution. The requester asks, an approver decides on a separate channel, and the requester repeats the call.

```js
const heros = createAgenticApp({
  authorize: ({ context }) => context.apiKey === process.env.AGENT_API_KEY
    ? { principal: "agent:shop" }
    : false,
  // Who may approve. Without this callback every approval is refused.
  authorizeApprover: ({ context }) => context.session?.role === "approver"
    ? { principal: `user:${context.session.userId}` }
    : false,
  // Tell the approver. `input` is exactly what will run.
  onApprovalRequest: async ({ request_id, action, input, principal, expires_at }) => {
    await notifyApprovers({ request_id, action, input, principal, expires_at });
  }
});

// Your approver page. The session must come from a login the agent does not have.
app.post("/approvals/:id", async (req, res) => {
  const context = { session: { userId: req.session.userId, role: req.session.role } };
  res.json(await heros.approve({ requestId: req.params.id, context }));
});
```

1. The first `execute()` returns `APPROVAL_REQUIRED` with `approval: { request_id, action, expires_at }`. The `request_id` is a reference. It approves nothing, and nothing else in the reply does either.
2. The approver calls `approve({ requestId, context })` or `deny({ requestId, context })`. Neither is reachable through `execute()` or listed in `manifest()`.
3. The requester calls `execute()` again with the same input and `approvalRequestId`. While undecided it gets `APPROVAL_REQUIRED` again; after a refusal it gets `APPROVAL_DENIED`.

An approval is bound to the requesting principal, the action name, and the input hash. It expires (five minutes from the request by default, set `ttlMs` on the store) and works once. The receipt's `approved_by` is the principal returned by `authorizeApprover`.

The requesting principal cannot approve its own action (`SELF_APPROVAL_FORBIDDEN`). If your agent runs under its user's principal, give the agent its own, such as `agent:maya`. `allowSelfApproval: true` turns the check off; the receipt then shows the same name twice.

What the SDK cannot check: that the approver credential is out of the agent's reach. An agent that can read the approver's session, or write the approval store file, can still approve itself. Show approvers the `input` from `onApprovalRequest`, not the agent's description of it.

### Moving from approval tokens

Earlier versions returned an `approval_token` to the caller, which let an agent approve itself. That token is gone and there is no option to bring it back.

| Before | Now |
|---|---|
| `response.approval.approval_token` | `response.approval.request_id`, a reference only |
| `execute({ approvalToken })` | an approver calls `approve()`, then `execute({ approvalRequestId })`; `approvalToken` is refused |
| `approved_by` was the requester | `approved_by` is the approver |
| custom store: `issue()`, `redeem()` | `request()`, `get()`, `decide()`, `redeem()`; an older store throws at startup |

Requests that were pending in an `approvals.json` written by an earlier version must be made again.

## Idempotency

Pass `idempotencyKey` for actions that should be safe to retry. HEROS replays the original response for the same key and same input, and returns `IDEMPOTENCY_CONFLICT` if the key is reused with different input.

Concurrent callers are serialized. Inside one process an in-flight map makes followers wait for the leader. With `createFileReceiptStore()`, the store also takes a host-local lock file derived from the key, plus a global lock around file writes, so separate Node processes replay instead of both executing. This is **host-local**, not a distributed lock; a handler that runs longer than the 120 s stale threshold can lose exclusivity. See `THREAT_MODEL.md`.

## Receipt

Every successful action emits a receipt with:

- receipt id
- action name
- input hash
- result hash
- principal
- approval proof when required
- idempotency key when provided
- action annotations
- timestamp

Receipts are stored in memory by default. Use `createFileReceiptStore()` for dependency-free persistence; it takes host-local lock files so separate processes on one machine do not overwrite each other. For multi-host or high-volume deployments, provide a database-backed `receiptStore`.

## Merkle receipts

Wrap any receipt store to turn independent receipts into an append-only SHA-256
Merkle log. Each receipt gains `prev_hash`, `entry_hash`, and `merkle_root`.
The leaf binds the unsigned projection:

```
receipt_id, action, input_hash, result_hash, principal, approval_state,
idempotency_key, deliberation_hash, annotations, metadata, created_at
```

```js
import {
  createAgenticApp,
  createFileReceiptStore,
  createMerkleReceiptStore
} from "@soumyadebnath1619/agentic";

const store = createMerkleReceiptStore({
  store: createFileReceiptStore({ path: ".heros/receipts.json" })
});
const heros = createAgenticApp({ receiptStore: store });

const result = await heros.execute({ name: "cart.add_item", input });
console.log(result.receipt.entry_hash);
console.log(store.root());
console.log(store.inclusionProof(result.receipt.receipt_id));
console.log(await store.verify());
```

Guarantees:

- Changing any bound field changes the leaf and the root.
- `merkle_root` and `inclusion_proof` are excluded from the leaf projection so
  they can be attached without invalidating the leaf.
- `verify()` recomputes every leaf, checks the `prev_hash` chain, checks the
  deliberation trace hash, and recomputes the root.
- Odd tree levels promote the final node unchanged.
- Append maintains a Merkle frontier and updates the root in **O(log n)**.
  With Ed25519 signing and an in-memory store, measured p99 was **0.62 ms at
  5200 receipts**; the pre-frontier implementation measured **33.8 ms** at
  5000 receipts. `createFileReceiptStore` still rewrites its whole JSON file and
  `verify()` still recomputes every leaf, so end-to-end file-store append is not
  O(log n).

## Score-triggered reflection

Reflection is opt-in and conditional. It runs only when a verifier returns a
score below the threshold or a configured stable error code.

```js
heros.action({
  name: "migration.apply",
  inputSchema,
  verification: {
    threshold: 0.72,
    errorCodes: ["SHADOW_RISK_HIGH"],
    maxAttempts: 1,
    verify: async ({ result }) => ({
      score: result.risk_score < 0.4 ? 0.91 : 0.31,
      errorCode: result.risk_score < 0.4 ? null : "SHADOW_RISK_HIGH"
    }),
    reflect: async () => ({
      result: { plan: "expand -> backfill -> contract", risk_score: 0.22 }
    })
  },
  handler: async () => ({ plan: "drop immediately", risk_score: 0.82 })
});
```

The receipt gains a `deliberation` object with the trigger decision, scores,
attempt count, and a bounded execute/verify/reflect trace. `deliberation_hash`
is the SHA-256 of that trace and is bound into the Merkle leaf. Verifier or
reflector failures fail closed with `VERIFIER_FAILED` or `REFLECTION_FAILED`.

## Durable Stores

```js
import {
  createAgenticApp,
  createFileApprovalStore,
  createFileReceiptStore
} from "@soumyadebnath1619/agentic";

const heros = createAgenticApp({
  receiptStore: createFileReceiptStore({ path: ".heros/receipts.json" }),
  approvalStore: createFileApprovalStore({ path: ".heros/approvals.json" })
});
```

The file stores persist receipts, idempotency records, and approval requests across process restarts. They use host-local lock files so concurrent processes on one machine do not lose updates. They are **not** a distributed lock: use a database-backed store when multiple hosts write to the same action surface, and read `THREAT_MODEL.md` for the remaining limits.

## Production Checklist

- Keep actions explicit; do not expose arbitrary DOM clicks or free-form code execution.
- Require auth for all state-changing actions.
- Require approval for destructive or high-value actions, and keep the approver credential where the agent process cannot read it.
- Use strict schemas with `additionalProperties: false`, length limits, charset limits, and `safeText: true` on user-facing strings.
- Persist receipts and idempotency records outside process memory.
- Keep the receipt file on one host, or use a database-backed store when multiple hosts write.
- Wrap the receipt store with `createMerkleReceiptStore` and verify the log on a schedule.
- Read `THREAT_MODEL.md`; keep the documented limits aligned with the tests.
- Use score-triggered reflection only for actions with a real verifier; never enable it unconditionally.
- Run `npm run test:agentic`, `npm run test:agentic-site`, and `npm run demo:agentic` before shipping.
