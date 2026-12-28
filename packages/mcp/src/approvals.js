// SPDX-License-Identifier: MIT
// Copyright (c) 2024-2026 Soumya Debnath
//
// Human approval for forge_analyze. The caller only ever receives a request id,
// which is a reference and approves nothing. An approver signs a decision with
// an Ed25519 private key that the server never holds. The server keeps the
// matching public key, so neither its replies, its environment, nor its data
// directory contain anything that can be turned into an approval.

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign,
  verify,
} from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { ToolError } from "./errors.js";
import { assertNoSymlink, readJsonFile, writeJsonAtomic } from "./io.js";

const APPROVALS_DIR = ".heros-approvals";
const REQUEST_ID_PATTERN = /^hreq_[0-9a-f]{36}$/;
const APPROVER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/;

// Full digests: a signature must not be reusable for another schema pair.
function schemaHash(schema) {
  return createHash("sha256").update(schema).digest("hex");
}

function requestPath(dataDir, requestId) {
  return join(dataDir, APPROVALS_DIR, `${requestId}.request.json`);
}

function decisionPath(dataDir, requestId) {
  return join(dataDir, APPROVALS_DIR, `${requestId}.decision.json`);
}

function signedPayload({ requestId, fromHash, toHash, decision, approver, decidedAt }) {
  return Buffer.from(
    JSON.stringify([
      "heros.forge_analyze.approval.v1",
      requestId,
      fromHash,
      toHash,
      decision,
      approver,
      decidedAt,
    ])
  );
}

// One public key per approver: <dir>/<approver name>.pem
export async function loadApprovers(dir) {
  const approvers = new Map();
  for (const file of (await fs.readdir(dir)).sort()) {
    if (!file.endsWith(".pem")) continue;
    const name = file.slice(0, -".pem".length);
    if (!APPROVER_PATTERN.test(name)) {
      throw new Error(`approver key ${file}: the file name must be <approver>.pem`);
    }
    const pem = await fs.readFile(join(dir, file), "utf8");
    if (pem.includes("PRIVATE KEY")) {
      throw new Error(`approver key ${file} is a private key; the server must only have the public key`);
    }
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== "ed25519") {
      throw new Error(`approver key ${file} must be an Ed25519 public key`);
    }
    approvers.set(name, key);
  }
  return approvers;
}

export class ApprovalStore {
  constructor({
    approvers = new Map(),
    ttlMs = 300_000,
    maxPending = 256,
    now = () => Date.now(),
  } = {}) {
    this.approvers = approvers;
    this.ttlMs = ttlMs;
    this.maxPending = maxPending;
    this.now = now;
    this.pending = new Map();
  }

  // Returns null when no approver is configured: nobody could decide.
  async request({ dataDir, requester, requestedBy, fromSchema, toSchema }) {
    if (this.approvers.size === 0) return null;
    await this.sweep();
    if (this.pending.size >= this.maxPending) {
      throw new ToolError("RATE_LIMITED", "Too many approval requests are waiting.", {
        retryable: true,
      });
    }

    const requestId = `hreq_${randomBytes(18).toString("hex")}`;
    const expiresAt = this.now() + this.ttlMs;
    const view = {
      request_id: requestId,
      expires_at: new Date(expiresAt).toISOString(),
    };
    this.pending.set(requestId, {
      requester,
      fromHash: schemaHash(fromSchema),
      toHash: schemaHash(toSchema),
      expiresAt,
      dataDir,
      view,
    });
    try {
      const dir = join(dataDir, APPROVALS_DIR);
      await assertNoSymlink(dir);
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      await writeJsonAtomic(requestPath(dataDir, requestId), {
        ...view,
        requested_by: requestedBy,
        from_schema: fromSchema,
        to_schema: toSchema,
      });
    } catch (error) {
      this.pending.delete(requestId);
      throw error;
    }
    return view;
  }

  // status: "approved" | "denied" | "pending" | "invalid"
  async redeem({ requestId, requester, fromSchema, toSchema }) {
    if (!REQUEST_ID_PATTERN.test(requestId)) {
      return { status: "invalid", reason: "Approval request id format is invalid." };
    }
    const record = this.pending.get(requestId);
    // One reason for all three, so a caller cannot probe other callers' requests.
    if (
      !record ||
      record.requester !== requester ||
      record.fromHash !== schemaHash(fromSchema) ||
      record.toHash !== schemaHash(toSchema)
    ) {
      return {
        status: "invalid",
        reason:
          "Approval request is unknown, already used, or bound to another caller or schema pair. Re-run forge_analyze without approval_request_id to open a new one.",
      };
    }
    if (this.now() >= record.expiresAt) {
      await this.forget(requestId, record);
      return { status: "invalid", reason: "Approval request expired (5-minute TTL)." };
    }

    const decision = await readJsonFile(decisionPath(record.dataDir, requestId));
    if (!decision) return { status: "pending", view: record.view };

    const key = this.approvers.get(decision.approver);
    const payload = signedPayload({
      requestId,
      fromHash: record.fromHash,
      toHash: record.toHash,
      decision: decision.decision,
      approver: decision.approver,
      decidedAt: decision.decided_at,
    });
    if (
      !key ||
      typeof decision.signature !== "string" ||
      !["approved", "denied"].includes(decision.decision) ||
      !verify(null, payload, key, Buffer.from(decision.signature, "base64"))
    ) {
      return {
        status: "invalid",
        reason:
          "The recorded decision is not signed by a configured approver for this migration.",
      };
    }

    // Single use. The delete is the claim, so two concurrent calls cannot both win.
    if (!(await this.forget(requestId, record))) {
      return { status: "invalid", reason: "Approval request was already used." };
    }
    return {
      status: decision.decision,
      approval: {
        request_id: requestId,
        approved_by: decision.approver,
        approved_at: decision.decided_at,
      },
    };
  }

  // Drops the request and its schemas. The signed decision stays as a record.
  async forget(requestId, record) {
    const claimed = this.pending.delete(requestId);
    await fs.unlink(requestPath(record.dataDir, requestId)).catch(() => {});
    return claimed;
  }

  async sweep() {
    const now = this.now();
    for (const [requestId, record] of this.pending) {
      if (record.expiresAt <= now) await this.forget(requestId, record);
    }
  }
}

// ── Approver side: used by `heros-mcp approve` and `heros-mcp deny` ─────────

export async function readApprovalRequest({ dataDir, requestId }) {
  if (typeof requestId !== "string" || !REQUEST_ID_PATTERN.test(requestId)) {
    throw new Error("the request id must look like hreq_<36 hex characters>");
  }
  const request = await readJsonFile(requestPath(dataDir, requestId));
  if (!request) {
    throw new Error(`no pending request ${requestId} in ${join(dataDir, APPROVALS_DIR)}`);
  }
  if (typeof request.from_schema !== "string" || typeof request.to_schema !== "string") {
    throw new Error(`request ${requestId} is malformed`);
  }
  return request;
}

// Signs the schemas the approver was shown. If the request file was changed
// after the server wrote it, the server refuses the signature.
export async function writeDecision({
  dataDir,
  requestId,
  request,
  decision,
  approver,
  privateKeyPem,
  passphrase,
}) {
  const key = createPrivateKey({ key: privateKeyPem, passphrase });
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error("the approver key must be an Ed25519 private key");
  }
  const decidedAt = new Date().toISOString();
  const payload = signedPayload({
    requestId,
    fromHash: schemaHash(request.from_schema),
    toHash: schemaHash(request.to_schema),
    decision,
    approver,
    decidedAt,
  });
  await writeJsonAtomic(decisionPath(dataDir, requestId), {
    request_id: requestId,
    decision,
    approver,
    decided_at: decidedAt,
    from_sha256: schemaHash(request.from_schema),
    to_sha256: schemaHash(request.to_schema),
    signature: sign(null, payload, key).toString("base64"),
  });
}
