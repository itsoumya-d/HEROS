import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  createAgenticApp,
  createFileApprovalStore,
  createFileReceiptStore,
  createMemoryApprovalStore,
  createMemoryReceiptStore
} from "../src/index.js";

const addItemSchema = {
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
};

test("registers actions and exposes an MCP-shaped manifest", () => {
  const app = createAgenticApp({
    name: "shop-agentic",
    version: "0.1.0",
    description: "Shop actions for agents."
  });

  app.action({
    name: "cart.add_item",
    title: "Add item",
    description: "Add a catalog item to the cart.",
    inputSchema: addItemSchema,
    authRequired: true,
    annotations: {
      idempotent: true
    },
    handler: () => ({ added: true })
  });

  const manifest = app.manifest();
  assert.equal(manifest.mcp_protocol_version, "2025-11-25");
  assert.equal(manifest.tools.length, 1);
  assert.equal(manifest.tools[0].name, "cart.add_item");
  assert.equal(manifest.tools[0].annotations.idempotent, true);
  assert.equal(manifest.tools[0].input_schema.properties.sku.safeText, true);
});

test("rejects unsafe user-facing action metadata", () => {
  const app = createAgenticApp();

  assert.throws(
    () => app.action({
      name: "cart.add_item",
      title: "Add cafe item",
      description: "Caf\u00e9 action.",
      inputSchema: addItemSchema,
      handler: () => ({})
    }),
    /printable ASCII/
  );

  assert.throws(
    () => app.action({
      name: "cart add item",
      inputSchema: addItemSchema,
      handler: () => ({})
    }),
    /Action name/
  );
});

test("executes a valid action and emits an auditable receipt", async () => {
  const receiptStore = createMemoryReceiptStore();
  const app = createAgenticApp({
    receiptStore,
    authorize: () => ({ principal: "agent:test" })
  });

  app.action({
    name: "cart.add_item",
    title: "Add item",
    description: "Add a catalog item to the cart.",
    inputSchema: addItemSchema,
    authRequired: true,
    handler: ({ input }) => ({
      line: `${input.sku}:${input.quantity}`
    })
  });

  const response = await app.execute({
    name: "cart.add_item",
    input: { sku: "BOOK-1", quantity: 2 },
    context: { apiKey: "test" }
  });

  assert.equal(response.ok, true);
  assert.equal(response.action, "cart.add_item");
  assert.equal(response.result.line, "BOOK-1:2");
  assert.match(response.receipt.receipt_id, /^hr_/);
  assert.equal(response.receipt.principal, "agent:test");
  assert.equal(response.receipt.approval.required, false);
  assert.equal((await receiptStore.list()).length, 1);
});

test("rejects invalid input with deterministic error shape", async () => {
  const app = createAgenticApp();
  app.action({
    name: "cart.add_item",
    inputSchema: addItemSchema,
    handler: () => ({})
  });

  const wrongType = await app.execute({
    name: "cart.add_item",
    input: { sku: "BOOK-1", quantity: "2" }
  });
  assert.equal(wrongType.ok, false);
  assert.equal(wrongType.error_code, "INVALID_INPUT");
  assert.equal(wrongType.retryable, false);

  const extraField = await app.execute({
    name: "cart.add_item",
    input: { sku: "BOOK-1", quantity: 2, coupon: "SAVE" }
  });
  assert.equal(extraField.error_code, "INVALID_INPUT");
  assert.match(extraField.issues.join(" "), /not allowed/);

  const unsafeText = await app.execute({
    name: "cart.add_item",
    input: { sku: "BOOK-\n", quantity: 2 }
  });
  assert.equal(unsafeText.error_code, "INVALID_INPUT");
});

test("preserves auth denial for protected actions", async () => {
  const app = createAgenticApp({
    authorize: ({ context }) => context.apiKey === "ok"
      ? { principal: "agent:authorized", scopes: ["cart:write"] }
      : false
  });

  app.action({
    name: "cart.add_item",
    inputSchema: addItemSchema,
    authRequired: true,
    handler: () => ({ added: true })
  });

  const denied = await app.execute({
    name: "cart.add_item",
    input: { sku: "BOOK-1", quantity: 1 }
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.error_code, "UNAUTHORIZED");

  const allowed = await app.execute({
    name: "cart.add_item",
    input: { sku: "BOOK-1", quantity: 1 },
    context: { apiKey: "ok" }
  });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.receipt.principal, "agent:authorized");
});

test("requires, redeems, and invalidates approvals", async () => {
  const app = createAgenticApp({
    approvalStore: createMemoryApprovalStore(),
    authorize: () => ({ principal: "agent:checkout" }),
    authorizeApprover: () => ({ principal: "user:maya" })
  });

  app.action({
    name: "checkout.apply_discount",
    title: "Apply discount",
    description: "Apply a discount to the current cart.",
    inputSchema: {
      type: "object",
      required: ["code"],
      additionalProperties: false,
      properties: {
        code: {
          type: "string",
          minLength: 3,
          maxLength: 24,
          pattern: "^[A-Z0-9-]+$",
          safeText: true
        }
      }
    },
    authRequired: true,
    approvalRequired: true,
    annotations: {
      destructive: true
    },
    handler: ({ input }) => ({ applied: input.code })
  });

  const challenge = await app.execute({
    name: "checkout.apply_discount",
    input: { code: "SAVE-25" },
    context: { apiKey: "ok" }
  });
  assert.equal(challenge.ok, false);
  assert.equal(challenge.error_code, "APPROVAL_REQUIRED");
  assert.match(challenge.approval.request_id, /^hreq_/);
  assert.equal((await app.approve({ requestId: challenge.approval.request_id })).ok, true);

  const mismatched = await app.execute({
    name: "checkout.apply_discount",
    input: { code: "OTHER" },
    context: { apiKey: "ok" },
    approvalRequestId: challenge.approval.request_id
  });
  assert.equal(mismatched.error_code, "INVALID_APPROVAL_TOKEN");

  const approved = await app.execute({
    name: "checkout.apply_discount",
    input: { code: "SAVE-25" },
    context: { apiKey: "ok" },
    approvalRequestId: challenge.approval.request_id
  });
  assert.equal(approved.ok, true);
  assert.equal(approved.receipt.approval.required, true);
  assert.equal(approved.receipt.approval.approved_by, "user:maya");

  const reused = await app.execute({
    name: "checkout.apply_discount",
    input: { code: "SAVE-25" },
    context: { apiKey: "ok" },
    approvalRequestId: challenge.approval.request_id
  });
  assert.equal(reused.error_code, "INVALID_APPROVAL_TOKEN");
});

test("replays idempotent results and rejects idempotency conflicts", async () => {
  let calls = 0;
  const app = createAgenticApp();
  app.action({
    name: "cart.add_item",
    inputSchema: addItemSchema,
    annotations: {
      idempotent: true
    },
    handler: () => {
      calls += 1;
      return { calls };
    }
  });

  const first = await app.execute({
    name: "cart.add_item",
    input: { sku: "BOOK-1", quantity: 1 },
    idempotencyKey: "cart-add-1"
  });
  const replay = await app.execute({
    name: "cart.add_item",
    input: { sku: "BOOK-1", quantity: 1 },
    idempotencyKey: "cart-add-1"
  });
  const conflict = await app.execute({
    name: "cart.add_item",
    input: { sku: "BOOK-1", quantity: 2 },
    idempotencyKey: "cart-add-1"
  });

  assert.equal(first.ok, true);
  assert.equal(replay.ok, true);
  assert.equal(replay._idempotent, true);
  assert.equal(replay.receipt.receipt_id, first.receipt.receipt_id);
  assert.equal(calls, 1);
  assert.equal(conflict.error_code, "IDEMPOTENCY_CONFLICT");
});

test("64 concurrent requests with one idempotency key execute once", async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const app = createAgenticApp();
  app.action({
    name: "cart.add_item",
    inputSchema: addItemSchema,
    annotations: {
      idempotent: true
    },
    handler: async () => {
      calls += 1;
      await gate;
      return { calls };
    }
  });

  const requests = Array.from({ length: 64 }, () =>
    app.execute({
      name: "cart.add_item",
      input: { sku: "BOOK-1", quantity: 1 },
      idempotencyKey: "cart-add-concurrent"
    })
  );

  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls, 1, "handler must only start once while the leader is in flight");
  release();
  const results = await Promise.all(requests);

  assert.equal(calls, 1);
  assert.equal(results.filter((result) => result.ok).length, 64);
  assert.equal(results.filter((result) => result._idempotent === true).length, 63);
  assert.equal(results.filter((result) => result._idempotent === false).length, 1);

  const receiptIds = new Set(results.map((result) => result.receipt.receipt_id));
  assert.equal(receiptIds.size, 1);
  const receipts = await app.receiptStore.list();
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].receipt_id, [...receiptIds][0]);
});

test("concurrent idempotency followers reject a different payload", async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const app = createAgenticApp();
  app.action({
    name: "cart.add_item",
    inputSchema: addItemSchema,
    annotations: {
      idempotent: true
    },
    handler: async () => {
      calls += 1;
      await gate;
      return { calls };
    }
  });

  const leader = app.execute({
    name: "cart.add_item",
    input: { sku: "BOOK-1", quantity: 1 },
    idempotencyKey: "cart-add-conflict"
  });
  const follower = app.execute({
    name: "cart.add_item",
    input: { sku: "BOOK-1", quantity: 2 },
    idempotencyKey: "cart-add-conflict"
  });

  await new Promise((resolve) => setTimeout(resolve, 10));
  release();
  const [first, second] = await Promise.all([leader, follower]);

  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  assert.equal(second.error_code, "IDEMPOTENCY_CONFLICT");
  assert.equal(calls, 1);
});

test("64 worker processes execute one idempotency key once", { timeout: 120_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "heros-cross-process-"));
  const storePath = join(dir, "receipts.json");
  const counterPath = join(dir, "handler.log");
  const workerPath = fileURLToPath(
    new URL("./fixtures/idempotency-worker.mjs", import.meta.url)
  );
  const env = {
    ...process.env,
    HEROS_STORE_PATH: storePath,
    HEROS_COUNTER_PATH: counterPath,
    HEROS_IDEMPOTENCY_KEY: "cross-process-64"
  };

  const children = Array.from({ length: 64 }, () =>
    spawn(process.execPath, [workerPath], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    })
  );
  const results = await Promise.all(
    children.map(
      (child) =>
        new Promise((resolve, reject) => {
          let stdout = "";
          let stderr = "";
          child.stdout.setEncoding("utf8");
          child.stderr.setEncoding("utf8");
          child.stdout.on("data", (chunk) => {
            stdout += chunk;
          });
          child.stderr.on("data", (chunk) => {
            stderr += chunk;
          });
          child.on("error", reject);
          child.on("close", (code) => {
            if (code !== 0) {
              reject(new Error(`worker exited ${code}: ${stderr.slice(0, 400)}`));
              return;
            }
            try {
              resolve(JSON.parse(stdout));
            } catch {
              reject(new Error(`invalid worker output: ${stdout.slice(0, 200)}`));
            }
          });
        })
    )
  );

  assert.equal(results.length, 64);
  assert.equal(
    results.filter((result) => result.ok).length,
    64,
    JSON.stringify(results.filter((result) => !result.ok))
  );
  assert.equal(results.filter((result) => result.idempotent === true).length, 63);
  assert.equal(results.filter((result) => result.idempotent === false).length, 1);
  assert.equal(new Set(results.map((result) => result.receipt_id)).size, 1);

  const counterLines = (await readFile(counterPath, "utf8"))
    .split(/\r?\n/)
    .filter(Boolean);
  assert.equal(counterLines.length, 1);

  const state = JSON.parse(await readFile(storePath, "utf8"));
  assert.equal(state.receipts.length, 1);
  assert.equal(Object.keys(state.idempotency).length, 1);
});

test("file receipt store persists receipts and idempotency across app instances", async () => {
  const dir = await mkdtemp(join(tmpdir(), "heros-agentic-"));
  const receiptPath = join(dir, "receipts.json");
  let calls = 0;

  function appWithStore() {
    const app = createAgenticApp({
      receiptStore: createFileReceiptStore({ path: receiptPath })
    });
    app.action({
      name: "cart.add_item",
      inputSchema: addItemSchema,
      annotations: {
        idempotent: true
      },
      handler: () => {
        calls += 1;
        return { calls };
      }
    });
    return app;
  }

  const first = await appWithStore().execute({
    name: "cart.add_item",
    input: { sku: "BOOK-1", quantity: 1 },
    idempotencyKey: "persisted-key"
  });
  const replay = await appWithStore().execute({
    name: "cart.add_item",
    input: { sku: "BOOK-1", quantity: 1 },
    idempotencyKey: "persisted-key"
  });
  const receipts = await createFileReceiptStore({ path: receiptPath }).list();

  assert.equal(first.ok, true);
  assert.equal(replay.ok, true);
  assert.equal(replay._idempotent, true);
  assert.equal(replay.receipt.receipt_id, first.receipt.receipt_id);
  assert.equal(receipts.length, 1);
  assert.equal(calls, 1);
});

test("file approval store persists approval challenges across app instances", async () => {
  const dir = await mkdtemp(join(tmpdir(), "heros-agentic-"));
  const approvalPath = join(dir, "approvals.json");

  function appWithStore() {
    const app = createAgenticApp({
      approvalStore: createFileApprovalStore({ path: approvalPath }),
      authorize: () => ({ principal: "agent:checkout" }),
      authorizeApprover: () => ({ principal: "user:maya" })
    });
    app.action({
      name: "checkout.apply_discount",
      inputSchema: {
        type: "object",
        required: ["code"],
        additionalProperties: false,
        properties: {
          code: {
            type: "string",
            minLength: 3,
            maxLength: 24,
            pattern: "^[A-Z0-9-]+$",
            safeText: true
          }
        }
      },
      authRequired: true,
      approvalRequired: true,
      handler: ({ input }) => ({ applied: input.code })
    });
    return app;
  }

  const challenge = await appWithStore().execute({
    name: "checkout.apply_discount",
    input: { code: "SAVE-25" },
    context: { apiKey: "ok" }
  });
  const decision = await appWithStore().approve({ requestId: challenge.approval.request_id });
  assert.equal(decision.ok, true);
  const approved = await appWithStore().execute({
    name: "checkout.apply_discount",
    input: { code: "SAVE-25" },
    context: { apiKey: "ok" },
    approvalRequestId: challenge.approval.request_id
  });
  const reused = await appWithStore().execute({
    name: "checkout.apply_discount",
    input: { code: "SAVE-25" },
    context: { apiKey: "ok" },
    approvalRequestId: challenge.approval.request_id
  });

  assert.equal(challenge.error_code, "APPROVAL_REQUIRED");
  assert.equal(approved.ok, true);
  assert.equal(approved.receipt.approval.required, true);
  assert.equal(reused.error_code, "INVALID_APPROVAL_TOKEN");
});

// One approval-gated action. The agent and approver identities come from
// separate callbacks, the way a host would check two different credentials.
function approvalApp(options = {}) {
  const ran = [];
  const app = createAgenticApp({
    authorize: ({ context }) => (context.agent ? { principal: context.agent } : false),
    authorizeApprover: ({ context }) => (context.user ? { principal: context.user } : false),
    ...options
  });
  app.action({
    name: "db.drop_column",
    inputSchema: {
      type: "object",
      required: ["column"],
      properties: { column: { type: "string" } }
    },
    authRequired: true,
    approvalRequired: true,
    handler: ({ input }) => {
      ran.push(input.column);
      return { dropped: input.column };
    }
  });
  const call = (extra = {}) =>
    app.execute({
      name: "db.drop_column",
      input: { column: "email" },
      context: { agent: "agent:a" },
      ...extra
    });
  return { app, call, ran };
}

const approvalStores = {
  memory: async (options) => createMemoryApprovalStore(options),
  file: async (options) =>
    createFileApprovalStore({
      path: join(await mkdtemp(join(tmpdir(), "heros-approval-")), "approvals.json"),
      ...options
    })
};

test("the requester cannot approve its own action with anything in the reply", async () => {
  const { call, ran } = approvalApp();
  const challenge = await call();
  assert.equal(challenge.error_code, "APPROVAL_REQUIRED");

  for (const value of Object.values(challenge.approval)) {
    const asToken = await call({ approvalToken: value });
    const asReference = await call({ approvalRequestId: value });
    assert.equal(asToken.ok, false);
    assert.equal(asReference.ok, false);
  }
  assert.deepEqual(ran, []);
});

test("a store that returns a secret cannot leak it to the requester", async () => {
  const store = createMemoryApprovalStore();
  const { call } = approvalApp({
    approvalStore: {
      ...store,
      request: async (request) => ({ ...(await store.request(request)), secret: "s3cret" })
    }
  });
  const challenge = await call();
  assert.deepEqual(Object.keys(challenge.approval).sort(), ["action", "expires_at", "request_id"]);
  assert.doesNotMatch(JSON.stringify(challenge), /s3cret/);
});

test("approval is refused without an authorized approver identity", async () => {
  const closed = createAgenticApp({ authorize: () => ({ principal: "agent:a" }) });
  closed.action({
    name: "db.drop_column",
    inputSchema: { type: "object" },
    authRequired: true,
    approvalRequired: true,
    handler: () => ({})
  });
  const pending = await closed.execute({ name: "db.drop_column" });
  const byDefault = await closed.approve({
    requestId: pending.approval.request_id,
    context: { user: "user:maya" }
  });
  assert.equal(byDefault.error_code, "UNAUTHORIZED");

  for (const answer of [true, null, {}, { principal: "" }, { ok: false, principal: "user:maya" }]) {
    const { app, call } = approvalApp({ authorizeApprover: () => answer });
    const requestId = (await call()).approval.request_id;
    assert.equal((await app.approve({ requestId })).error_code, "UNAUTHORIZED");
    assert.equal((await call({ approvalRequestId: requestId })).error_code, "APPROVAL_REQUIRED");
  }
});

test("the requesting principal cannot approve itself unless the host allows it", async () => {
  const { app, call, ran } = approvalApp();
  const requestId = (await call()).approval.request_id;
  const self = await app.approve({ requestId, context: { user: "agent:a" } });
  assert.equal(self.error_code, "SELF_APPROVAL_FORBIDDEN");
  assert.equal((await call({ approvalRequestId: requestId })).ok, false);
  assert.deepEqual(ran, []);

  // A decision written straight to the store is checked again on use.
  await app.approvalStore.decide({ requestId, decision: "approved", approver: "agent:a" });
  const direct = await call({ approvalRequestId: requestId });
  assert.equal(direct.error_code, "SELF_APPROVAL_FORBIDDEN");
  assert.deepEqual(ran, []);

  const open = approvalApp({ allowSelfApproval: true });
  const openId = (await open.call()).approval.request_id;
  assert.equal((await open.app.approve({ requestId: openId, context: { user: "agent:a" } })).ok, true);
  const allowed = await open.call({ approvalRequestId: openId });
  assert.equal(allowed.receipt.approval.approved_by, "agent:a");
});

for (const [kind, createStore] of Object.entries(approvalStores)) {
  test(`${kind} store: an approval works once, for its requester, action, and input`, async () => {
    const { app, call, ran } = approvalApp({ approvalStore: await createStore() });
    const requestId = (await call()).approval.request_id;
    const user = { user: "user:maya" };
    assert.equal((await app.approve({ requestId, context: user })).ok, true);

    const otherInput = await call({ input: { column: "id" }, approvalRequestId: requestId });
    const otherAgent = await call({ context: { agent: "agent:b" }, approvalRequestId: requestId });
    assert.equal(otherInput.reason, "mismatch");
    assert.equal(otherAgent.reason, "mismatch");
    assert.deepEqual(ran, []);

    const attempts = await Promise.all(
      Array.from({ length: 8 }, () => call({ approvalRequestId: requestId }))
    );
    const done = attempts.filter((attempt) => attempt.ok);
    assert.equal(done.length, 1);
    assert.equal(done[0].receipt.principal, "agent:a");
    assert.equal(done[0].receipt.approval.approved_by, "user:maya");
    assert.deepEqual(ran, ["email"]);
    assert.equal((await call({ approvalRequestId: requestId })).reason, "used");
    assert.equal((await app.approve({ requestId, context: user })).reason, "used");
  });

  test(`${kind} store: denied, expired, and unknown requests do not run`, async () => {
    let now = new Date("2026-01-01T00:00:00.000Z");
    const { app, call, ran } = approvalApp({
      approvalStore: await createStore({ ttlMs: 1000 }),
      clock: () => now
    });
    const user = { user: "user:maya" };

    const denied = (await call()).approval.request_id;
    assert.equal((await app.deny({ requestId: denied, context: user })).status, "denied");
    assert.equal((await call({ approvalRequestId: denied })).error_code, "APPROVAL_DENIED");
    assert.equal((await app.approve({ requestId: denied, context: user })).reason, "denied");

    const approvedLate = (await call()).approval.request_id;
    const approvedInTime = (await call()).approval.request_id;
    assert.equal((await app.approve({ requestId: approvedInTime, context: user })).ok, true);
    now = new Date(now.getTime() + 1000);
    assert.equal((await app.approve({ requestId: approvedLate, context: user })).reason, "expired");
    assert.equal((await call({ approvalRequestId: approvedInTime })).reason, "expired");

    for (const requestId of ["", "hreq_guess", "__proto__", "constructor", 7, {}, ["x"]]) {
      assert.equal((await call({ approvalRequestId: requestId })).error_code, "INVALID_APPROVAL_TOKEN");
      assert.equal((await app.approve({ requestId, context: user })).reason, "missing");
    }
    assert.deepEqual(ran, []);
  });
}

test("the approver is shown the exact input that runs", async () => {
  const shown = [];
  const { app, call, ran } = approvalApp({ onApprovalRequest: (request) => shown.push(request) });
  const challenge = await call();
  const requestId = challenge.approval.request_id;
  assert.equal(shown[0].request_id, requestId);
  assert.equal(shown[0].principal, "agent:a");
  assert.deepEqual(shown[0].input, { column: "email" });
  await app.approve({ requestId, context: { user: "user:maya" } });

  // Changing the object after the call has started must not change what runs.
  const input = { column: "email" };
  const running = call({ input, approvalRequestId: requestId });
  input.column = "id";
  assert.equal((await running).ok, true);
  assert.deepEqual(ran, ["email"]);
});

test("a failed delivery fails closed without exposing the host error", async () => {
  const { call, ran } = approvalApp({
    onApprovalRequest: () => {
      throw new Error("https://hooks.example/secret-path");
    }
  });
  const response = await call();
  assert.equal(response.error_code, "APPROVAL_DELIVERY_FAILED");
  assert.doesNotMatch(JSON.stringify(response), /secret-path/);
  assert.deepEqual(ran, []);
});

test("an approval store that still issues tokens is rejected at startup", () => {
  assert.throws(
    () => createAgenticApp({ approvalStore: { issue: async () => ({}), redeem: async () => ({}) } }),
    /approvalStore must implement request/
  );
});
