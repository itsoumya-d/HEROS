# @soumyadebnath1619/mcp

Cross-platform MCP 2025-11-25 bridge for **forge** and **ledger**. One Node
process exposes both tool families over:

- **stdio** — for Claude Desktop, Cursor, Cline, and other MCP clients, and any MCP client
  that launches a subprocess.
- **Streamable HTTP** — a single `/mcp` endpoint with sessions, JSON responses,
  and `text/event-stream` streaming for remote agents and LangGraph services.

No bash, jq, awk, flock, or GNU coreutils. The bridge runs on macOS, Linux, and
Windows wherever Node 22+ runs. The Zero binaries remain the pure-compute layer.

## Quick start

```bash
# stdio (default)
node packages/mcp/bin/heros-mcp.mjs --stdio

# Streamable HTTP
node packages/mcp/bin/heros-mcp.mjs --http --port 8787 --data-dir ~/.heros
# endpoint: http://127.0.0.1:8787/mcp
# health:   http://127.0.0.1:8787/healthz
```

Point the bridge at the binaries with `HEROS_FORGE_BIN` and `HEROS_LEDGER_BIN`
(or `--forge-bin` / `--ledger-bin`). If they are on `PATH` as `forge` and
`ledger`, no configuration is needed.

### Claude / Cursor / Cline

```json
{
  "mcpServers": {
    "heros": {
      "command": "node",
      "args": ["/path/to/HEROS/packages/mcp/bin/heros-mcp.mjs", "--stdio"],
      "env": {
        "HEROS_FORGE_BIN": "/path/to/forge",
        "HEROS_LEDGER_BIN": "/path/to/ledger",
        "HEROS_DATA_DIR": "/path/to/heros-data"
      }
    }
  }
}
```

### Streamable HTTP

```bash
curl -s http://127.0.0.1:8787/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","clientInfo":{"name":"curl","version":"1"}}}'
# response carries Mcp-Session-Id
```

Send that header on every subsequent request. `Accept: text/event-stream`
returns SSE frames. `GET /mcp` opens a keepalive SSE stream and `DELETE /mcp`
terminates the session.

### Python / LangGraph

`python/heros_mcp_client.py` is a stdlib-only client:

```python
from heros_mcp_client import HerosMcpClient

client = HerosMcpClient(env={"HEROS_DATA_DIR": "/tmp/heros"})
client.initialize()
print(client.list_tools()["result"]["tools"])
result = client.call_tool("forge_analyze", {
    "from_schema": "TABLE users",
    "to_schema": "TABLE users\nDROP COLUMN email",
})
print(result["result"]["content"][0]["text"])
client.close()
```

## Tools

| Tool | Scope | Notes |
|---|---|---|
| `forge_analyze` | none | Schema risk analysis; destructive migrations wait for a signed human approval |
| `forge_shadow_analyze` | none | Executes the migration in a throwaway SQLite database and returns per-operation loss/errors plus a list-wise decision |
| `ledger_register` | rw | Idempotent org registration; returns `ORG_EXISTS` on replay |
| `ledger_invoice_create` | rw | Idempotent by `idempotency_key`; scoped to the authenticated org |
| `ledger_invoice_list` | ro | Paginated JSONL store; 1–1000 records per page |
| `ledger_invoice_count` | ro | Count for the authenticated org |

Every successful response includes `_rate_limit` with `remaining`, `reset_at`,
`limit`, and `window`.

## Shadow migration gate

`forge_analyze` now runs a shadow pass after the Zero binary analysis and before
opening an approval request. The sandbox:

1. Builds the `from_schema` in an ephemeral SQLite database.
2. Seeds 1–5 deterministic rows per table (`sample_rows`, default 3).
3. Rebuilds each changed table into the `to_schema`.
4. Measures dropped non-null values, removed rows, NULL violations, lossy type
   changes, and migration errors.
5. Scores `allow`, `require_approval`, and `deny` as a list with a published,
   deterministic feature model (`listwise.kind =
   "deterministic_listwise_surrogate"`).

The gate may only upgrade `decision_required`; it never downgrades a static
CRITICAL result. If the shadow recommends `deny` because the migration cannot
execute, `forge_analyze` returns `SHADOW_DENY` and a human approval cannot
override it. If SQLite is unavailable, the response says
`engine: "schema-only"` and labels the analysis conservative; it never claims
executed SQL.

Call it directly:

```json
{"tool":"forge_shadow_analyze","arguments":{
  "from_schema":"TABLE users\nCOLUMN id serial NOT_NULL PRIMARY_KEY\nCOLUMN email text NOT_NULL",
  "to_schema":"TABLE users\nCOLUMN id serial NOT_NULL PRIMARY_KEY",
  "sample_rows":3
}}
```

## Human approval

The agent cannot approve its own migration. It gets a request id that approves
nothing. A person signs a decision with their own Ed25519 key, and the server,
which only has the public key, checks the signature.

Set up each approver once. Keep the private key where the agent cannot use it
(another account or machine, or at least behind a passphrase):

```bash
openssl genpkey -algorithm ed25519 -aes256 -out ~/ana.key
mkdir -p approvers
openssl pkey -in ~/ana.key -pubout -out approvers/ana.pem
node packages/mcp/bin/heros-mcp.mjs --stdio --data-dir ~/.heros --approvers approvers
```

1. `forge_analyze` replies `decision_required: true` with
   `approval_request: { request_id, expires_at }`.
2. The approver runs this on a machine that can reach the data directory. It
   shows the exact schemas and asks before it signs. `deny` works the same way.

   ```bash
   node packages/mcp/bin/heros-mcp.mjs approve hreq_... --as ana --key ~/ana.key --data-dir ~/.heros
   ```
3. The agent repeats the call with the same schemas and `approval_request_id`,
   and gets `proceed_ok: true` and `approval: { request_id, approved_by, approved_at }`.

A request works once, for the caller and schema pair that opened it, for 5
minutes. It is lost if the server restarts. The signed decision stays in
`.heros-approvals/`. Without `--approvers` (or `HEROS_APPROVERS_DIR`) no approval
is possible. Approver keys are read at startup, so make that directory, and the
way the server is launched, read-only for the agent.

`forge_analyze` runs no migration. `proceed_ok` says that a human approved; the
step that applies the migration still has to require it.

## Receipt Inspector

`packages/mcp/ui/receipt-inspector.html` is a dependency-free static inspector.
It recomputes leaf hashes, the Merkle root, and inclusion proofs in the browser
with Web Crypto; no receipt data leaves the page.

```bash
node packages/mcp/ui/build-sample.mjs
node packages/mcp/ui/build-inspector.mjs
node packages/mcp/ui/audit-browser.mjs
```

The browser audit covers 1440×900, 768×1024, and 390×844 viewports, checks 44px
interactive targets, asserts no horizontal overflow, and loads a tampered log to
prove the UI reports integrity failures. Screenshots are written to
`packages/mcp/ui/artifacts/`.

## Security

- **API keys (optional).** Set `HEROS_API_KEY` for single-tenant stdio mode, or
  send `Authorization: Bearer <key>` / `X-Heros-Api-Key` over HTTP. Keys use the
  existing `heros_<ro|rw>_<key_id>_<secret>` format and are validated with
  HMAC-SHA256 against `.heros-keys` in `HEROS_DATA_DIR` (`HEROS_HMAC_SEED` is
  required). Invalid, revoked, or under-scoped keys fail closed.
- **Human approval gates.** `forge_analyze` returns `decision_required: true`
  for destructive migrations or a shadow-gate upgrade, and `proceed_ok: true`
  only after a configured approver has signed. See [Human approval](#human-approval).
  An approval cannot override a shadow `deny` (`SHADOW_DENY`).
- **Shadow gate.** Migrations execute in an ephemeral SQLite database before an
  approval challenge is issued; per-operation data loss and errors are returned
  in `shadow`.
- **Rate limits.** Token buckets per session: forge 200/h, shadow 100/h,
  register 10/h, create 1000/h, list 3000/h, count 6000/h. Limit `0` disables a
  tool.
- **Audit receipts.** Authenticated calls append to `.heros-audit`; failed auth
  attempts append to `.heros-audit-failed`.
- **State safety.** Atomic writes, `O_EXCL` advisory locks with stale-lock
  recovery, and symlink rejection for `.ledger-data`, `.ledger-invoices`,
  `.heros-keys`, and lock files.
- **No shell.** Binaries are invoked with `execFile` argument arrays; schema
  text is never interpolated into a shell command.

## State model

`HEROS_DATA_DIR` (or `--data-dir`) holds:

- `.ledger-data` — registered org JSON
- `.ledger-invoices` — JSONL invoices
- `.heros-keys` — API keys (when auth is enabled)
- `.heros-audit`, `.heros-audit-failed`
- `.heros-approvals/` — waiting approval requests and signed decisions
- `.ledger-data.lock`, `.ledger-invoices.lock`

The bridge owns these files; the ledger binary remains a pure function.

## Tests

```bash
cd packages/mcp
npm test
```

The suite covers the MCP handshake, both transports, signed forge approvals,
ledger idempotency and pagination, API-key HMAC validation, rate limiting,
audit writes, and SSE.

## Compatibility

The legacy `forge/mcp-bridge.sh` and `ledger/mcp-bridge.sh` remain available for
deployments that require bash/jq. `@soumyadebnath1619/mcp` exposes the same tool names and
response shapes, except for approval: `forge/mcp-bridge.sh` still returns an
`approval_nonce` that the agent can redeem by itself, so its `proceed_ok` is not
proof that a human approved.
