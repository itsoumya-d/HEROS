// SPDX-License-Identifier: MIT
// Copyright (c) 2024-2026 Soumya Debnath
//
// `heros-mcp approve <request_id>` and `heros-mcp deny <request_id>`. A person
// runs this with their own key, outside the agent's MCP session.

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { readApprovalRequest, writeDecision } from "./approvals.js";

// The schemas come from the agent. Escape everything but printable ASCII so
// terminal control codes and lookalike characters cannot hide a line.
function lines(text, gutter) {
  return text
    .split("\n")
    .map((line) => {
      const safe = line.replace(
        /[^\x20-\x7e]/gu,
        (char) => `\\u{${char.codePointAt(0).toString(16)}}`
      );
      return `${gutter} | ${safe}\n`;
    })
    .join("");
}

export function describeRequest(request) {
  const from = request.from_schema.split("\n");
  const to = request.to_schema.split("\n");
  const removed = from.filter((line) => !to.includes(line));
  const added = to.filter((line) => !from.includes(line));
  return (
    `Current schema\n${lines(request.from_schema, "from")}\n` +
    `Proposed schema\n${lines(request.to_schema, "to  ")}\n` +
    `Changed lines\n${removed.length ? lines(removed.join("\n"), "-   ") : ""}${
      added.length ? lines(added.join("\n"), "+   ") : ""
    }\n`
  );
}

export async function runDecision(command, argv, { input = process.stdin, output = process.stderr } = {}) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      as: { type: "string", default: process.env.HEROS_APPROVER },
      key: { type: "string", default: process.env.HEROS_APPROVER_KEY_FILE },
      "data-dir": { type: "string", default: process.env.HEROS_DATA_DIR ?? process.cwd() },
    },
  });
  if (positionals.length !== 1 || !values.as || !values.key) {
    throw new Error(
      `usage: heros-mcp ${command} <request_id> --as <approver> --key <private-key.pem> [--data-dir <dir>]`
    );
  }
  const [requestId] = positionals;
  const dataDir = resolve(values["data-dir"]);
  const request = await readApprovalRequest({ dataDir, requestId });
  const privateKeyPem = await readFile(values.key, "utf8");

  let hidden = false;
  const echo = new Writable({
    write(chunk, encoding, done) {
      if (!hidden) output.write(chunk);
      done();
    },
  });
  const reader = createInterface({ input, output: echo, terminal: Boolean(input.isTTY) });
  const answers = reader[Symbol.asyncIterator]();
  const ask = async (question, hide = false) => {
    output.write(question);
    hidden = hide;
    const { value } = await answers.next();
    hidden = false;
    if (hide) output.write("\n");
    return value ?? "";
  };

  try {
    output.write(`Request ${requestId}\n\n${describeRequest(request)}`);
    if ((await ask(`Type ${command} to sign as ${values.as}: `)).trim() !== command) {
      throw new Error("cancelled; nothing was signed");
    }
    let passphrase;
    if (privateKeyPem.includes("ENCRYPTED")) {
      passphrase = await ask("Key passphrase: ", true);
    } else {
      output.write("Warning: this key has no passphrase, so any process that can read the file can approve.\n");
    }
    await writeDecision({
      dataDir,
      requestId,
      request,
      decision: command === "approve" ? "approved" : "denied",
      approver: values.as,
      privateKeyPem,
      passphrase,
    });
    output.write(`Signed. The agent can now repeat its call with this request id.\n`);
  } finally {
    reader.close();
  }
}
