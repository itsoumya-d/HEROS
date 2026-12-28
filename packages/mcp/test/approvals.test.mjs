// SPDX-License-Identifier: MIT
// forge_analyze approval: nothing the calling agent receives, or can read from
// the server's files, is enough to get proceed_ok. Only a signature is.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  ApprovalStore,
  loadApprovers,
  readApprovalRequest,
  writeDecision,
} from "../src/approvals.js";
import { describeRequest } from "../src/approve-cli.js";
import { createSession } from "../src/server.js";
import { makeHarness } from "./helpers.mjs";

const BIN = fileURLToPath(new URL("../bin/heros-mcp.mjs", import.meta.url));
const FROM = "TABLE users\nCOLUMN id serial NOT_NULL PRIMARY_KEY\nCOLUMN email text NOT_NULL";
const TO = "TABLE users\nCOLUMN id serial NOT_NULL PRIMARY_KEY";
const schemas = { from_schema: FROM, to_schema: TO };

function pem(key) {
  return key.type === "private"
    ? key.export({ type: "pkcs8", format: "pem" })
    : key.export({ type: "spki", format: "pem" });
}

async function start(t, options) {
  const harness = await makeHarness(options);
  t.after(harness.cleanup);
  await harness.rpc("initialize", {});
  return harness;
}

async function open(harness) {
  const reply = await harness.call("forge_analyze", schemas);
  assert.equal(reply.decision_required, true);
  return { reply, id: reply.approval_request.request_id };
}

function repeat(harness, id, overrides = {}, session) {
  return harness.call(
    "forge_analyze",
    { ...schemas, approval_request_id: id, ...overrides },
    session
  );
}

function decisionFile(harness, id) {
  return join(harness.dataDir, ".heros-approvals", `${id}.decision.json`);
}

describe("forge_analyze: the calling agent cannot approve itself", () => {
  test("an undecided request stays pending and keeps its id", async (t) => {
    const harness = await start(t);
    const { reply, id } = await open(harness);
    const again = await repeat(harness, id);
    assert.equal(again.decision_required, true);
    assert.equal(again.proceed_ok, undefined);
    assert.deepEqual(again.approval_request, reply.approval_request);
  });

  test("human_acknowledgment_token is refused whatever it holds", async (t) => {
    const harness = await start(t);
    const { id } = await open(harness);
    await harness.decide(id);
    for (const token of [id, "", "0".repeat(16), 1, true, {}]) {
      const result = await harness.call("forge_analyze", {
        ...schemas,
        human_acknowledgment_token: token,
      });
      assert.equal(result.error_code, "INVALID_ACKNOWLEDGMENT_TOKEN");
      assert.equal(result.retryable, false);
    }
  });

  test("without a configured approver nothing can be approved", async (t) => {
    const harness = await start(t, { approvers: new Map() });
    const first = await harness.call("forge_analyze", schemas);
    assert.equal(first.decision_required, true);
    assert.equal(first.approval_request, undefined);
    assert.match(first.approval_prompt, /no approver configured/);
    const guess = await repeat(harness, `hreq_${"0".repeat(36)}`);
    assert.equal(guess.error_code, "INVALID_ACKNOWLEDGMENT_TOKEN");
    assert.deepEqual(await readdir(harness.dataDir), []);
  });

  test("no tool exposes a way to decide a request", async (t) => {
    const harness = await start(t);
    assert.equal(harness.server.toolNames.some((name) => /approv|deny|decide/.test(name)), false);
  });
});

describe("forge_analyze: an approver decides", () => {
  test("a signed approval works once and names the approver", async (t) => {
    const harness = await start(t);
    const { id } = await open(harness);
    await harness.decide(id);

    const approved = await repeat(harness, id);
    assert.equal(approved.proceed_ok, true);
    assert.equal(approved.decision_required, false);
    assert.equal(approved.approval.request_id, id);
    assert.equal(approved.approval.approved_by, "release-manager");
    assert.ok(Date.parse(approved.approval.approved_at) > 0);

    assert.equal((await repeat(harness, id)).error_code, "INVALID_ACKNOWLEDGMENT_TOKEN");
    // The schemas are gone, the signed decision stays as a record.
    assert.deepEqual(await readdir(join(harness.dataDir, ".heros-approvals")), [
      `${id}.decision.json`,
    ]);
  });

  test("two concurrent calls cannot both use one approval", async (t) => {
    const harness = await start(t);
    const { id } = await open(harness);
    await harness.decide(id);
    const results = await Promise.all([1, 2, 3].map(() => repeat(harness, id)));
    assert.equal(results.filter((result) => result.proceed_ok).length, 1);
  });

  test("a denial is final", async (t) => {
    const harness = await start(t);
    const { id } = await open(harness);
    await harness.decide(id, "denied");
    const denied = await repeat(harness, id);
    assert.equal(denied.error_code, "APPROVAL_DENIED");
    assert.equal(denied.proceed_ok, undefined);
    await harness.decide(id).catch(() => {});
    assert.equal((await repeat(harness, id)).proceed_ok, undefined);
  });

  test("an approval is bound to its schemas and its caller", async (t) => {
    const harness = await start(t);
    const { id } = await open(harness);
    await harness.decide(id);

    const other = await repeat(harness, id, { to_schema: "TABLE users\nDROP TABLE users" });
    assert.equal(other.error_code, "INVALID_ACKNOWLEDGMENT_TOKEN");

    const stranger = createSession({ id: "another-session" });
    await harness.rpc("initialize", {}, stranger);
    const stolen = await repeat(harness, id, {}, stranger);
    assert.equal(stolen.error_code, "INVALID_ACKNOWLEDGMENT_TOKEN");

    assert.equal((await repeat(harness, id)).proceed_ok, true);
  });

  test("requests expire, before or after the decision, and are bounded", async (t) => {
    const dataDir = await mkdtemp(join(tmpdir(), "heros-approvals-"));
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    let now = 1000;
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const store = new ApprovalStore({
      approvers: new Map([["ana", publicKey]]),
      ttlMs: 100,
      maxPending: 2,
      now: () => now,
    });
    const call = { dataDir, requester: "session:a", requestedBy: "anonymous", fromSchema: FROM, toSchema: TO };
    const { request_id: requestId } = await store.request(call);
    await writeDecision({
      dataDir,
      requestId,
      request: await readApprovalRequest({ dataDir, requestId }),
      decision: "approved",
      approver: "ana",
      privateKeyPem: pem(privateKey),
    });
    await store.request(call);
    await assert.rejects(() => store.request(call), (error) => error.code === "RATE_LIMITED");

    now += 100;
    const expired = await store.redeem({ ...call, requestId });
    assert.equal(expired.status, "invalid");
    assert.match(expired.reason, /expired/);
    assert.ok(await store.request(call));
    assert.equal(store.pending.size, 1);
  });
});

describe("forge_analyze: an agent that can write the data directory", () => {
  test("cannot forge, relabel, or move a decision", async (t) => {
    const harness = await start(t, {
      rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetAt: 0, limit: 1 }) },
    });
    const attacker = generateKeyPairSync("ed25519").privateKey;
    const forge = async (id, change) => {
      const decision = JSON.parse(await readFile(decisionFile(harness, id), "utf8"));
      await writeFile(decisionFile(harness, id), JSON.stringify(change(decision)));
    };

    // Signed by a key the server does not know, under a known and an unknown name.
    for (const approver of ["release-manager", "agent"]) {
      const { id } = await open(harness);
      await harness.decide(id, "approved", { approver, privateKeyPem: pem(attacker) });
      assert.equal((await repeat(harness, id)).error_code, "INVALID_ACKNOWLEDGMENT_TOKEN");
    }

    // A real denial turned into an approval, a renamed approver, no signature.
    for (const change of [
      (decision) => ({ ...decision, decision: "approved" }),
      (decision) => ({ ...decision, approver: "someone-else" }),
      (decision) => ({ ...decision, signature: undefined }),
      () => ({ decision: "approved", approver: "release-manager" }),
    ]) {
      const { id } = await open(harness);
      await harness.decide(id, "denied");
      await forge(id, change);
      assert.equal((await repeat(harness, id)).proceed_ok, undefined);
    }

    // A genuine approval copied onto another request for the same schemas.
    const first = await open(harness);
    await harness.decide(first.id);
    const second = await open(harness);
    await writeFile(
      decisionFile(harness, second.id),
      await readFile(decisionFile(harness, first.id), "utf8")
    );
    assert.equal((await repeat(harness, second.id)).proceed_ok, undefined);
  });

  test("cannot show the approver a different migration", async (t) => {
    const harness = await start(t);
    const { id } = await open(harness);
    const path = join(harness.dataDir, ".heros-approvals", `${id}.request.json`);
    const request = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, JSON.stringify({ ...request, to_schema: `${FROM}\nCOLUMN bio text NULLABLE` }));
    await harness.decide(id);
    const result = await repeat(harness, id);
    assert.equal(result.error_code, "INVALID_ACKNOWLEDGMENT_TOKEN");
    assert.equal(result.proceed_ok, undefined);
  });

  test("a request id cannot escape the approvals directory", async (t) => {
    const harness = await start(t);
    const result = await repeat(harness, "../../etc/passwd");
    assert.equal(result.error_code, "INVALID_ACKNOWLEDGMENT_TOKEN");
    await assert.rejects(() =>
      readApprovalRequest({ dataDir: harness.dataDir, requestId: "../../x" })
    );
  });
});

describe("approver keys and command", () => {
  async function tempDir(t) {
    const dir = await mkdtemp(join(tmpdir(), "heros-approver-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
  }

  test("only Ed25519 public keys load", async (t) => {
    const dir = await tempDir(t);
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    await writeFile(join(dir, "ana.pem"), pem(publicKey));
    await writeFile(join(dir, "notes.txt"), "ignored");
    assert.deepEqual([...(await loadApprovers(dir)).keys()], ["ana"]);

    await writeFile(join(dir, "bo.pem"), pem(privateKey));
    await assert.rejects(() => loadApprovers(dir), /private key/);
    await writeFile(
      join(dir, "bo.pem"),
      pem(generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey)
    );
    await assert.rejects(() => loadApprovers(dir), /Ed25519/);
    await assert.rejects(() => loadApprovers(join(dir, "missing")));
  });

  test("the approver sees control characters instead of running them", () => {
    const shown = describeRequest({
      from_schema: FROM,
      to_schema: `${TO}\nDROP TABLE users\u001b[2K\u001b[1A\rCOLUMN ok text\u202e`,
    });
    assert.equal(/[^\x20-\x7e\n]/.test(shown), false);
    assert.match(shown, /\+ {4}\| DROP TABLE users\\u\{1b\}/);
    assert.match(shown, /- {4}\| COLUMN email text NOT_NULL/);
  });

  function run(args, input) {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [BIN, ...args]);
      let stderr = "";
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.on("close", (code) => resolve({ code, stderr }));
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    });
  }

  test("heros-mcp approve signs with a passphrase-protected key", async (t) => {
    const dir = await tempDir(t);
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const keyPath = join(dir, "ana.key");
    await writeFile(
      keyPath,
      privateKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "open sesame" })
    );
    await mkdir(join(dir, "approvers"));
    await writeFile(join(dir, "approvers", "ana.pem"), pem(publicKey));

    const harness = await start(t, { approvers: await loadApprovers(join(dir, "approvers")) });
    const { id } = await open(harness);
    const args = ["approve", id, "--as", "ana", "--key", keyPath, "--data-dir", harness.dataDir];

    const cancelled = await run(args, "no\n");
    assert.equal(cancelled.code, 1);
    const wrong = await run(args, "approve\nwrong\n");
    assert.equal(wrong.code, 1);
    assert.equal((await repeat(harness, id)).decision_required, true);

    const signed = await run(args, "approve\nopen sesame\n");
    assert.equal(signed.code, 0, signed.stderr);
    assert.match(signed.stderr, /- {4}\| COLUMN email text NOT_NULL/);
    assert.equal(signed.stderr.includes("open sesame"), false);
    const approved = await repeat(harness, id);
    assert.equal(approved.proceed_ok, true);
    assert.equal(approved.approval.approved_by, "ana");
  });
});
