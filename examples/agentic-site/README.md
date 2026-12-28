# HEROS Agentic Site Demo

This sample website shows the first launchable HEROS SDK flow:

1. A developer imports the local SDK.
2. The site registers explicit actions.
3. The site exposes a manifest at `/heros/manifest`.
4. An agent-like caller executes actions through `/heros/actions`.
5. HEROS preserves auth, approval, idempotency, and receipt behavior.

Run the integration proof:

```bash
npm run test:agentic-site
node examples/agentic-site/agent-demo.mjs
```

Run the website:

```bash
node examples/agentic-site/server.mjs
```

The server prints the local URL. Open it, load the manifest, then trigger the demo agent action.

The protected API expects:

```text
Authorization: Bearer demo-agent-key
```

## Approving an action

`checkout.apply_discount` needs a human decision. The agent gets back
`APPROVAL_REQUIRED` with a `request_id`, which is a reference and approves
nothing. The approver uses a different key:

```bash
curl -s $URL/heros/approvals -H 'authorization: Bearer demo-approver-key'
curl -s $URL/heros/approvals -H 'authorization: Bearer demo-approver-key' \
  -d '{"requestId":"hreq_...","decision":"approve"}'
```

The agent then repeats the same call with `"approvalRequestId": "hreq_..."`.
Calling `/heros/approvals` with the agent key is refused. Both keys are fixed
demo values: give a real approver a login the agent process cannot read.

The demo intentionally uses declared safe actions instead of DOM auto-clicking. DOM hints and browser-agent adapters belong in a later production tranche.
