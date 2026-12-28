export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export interface JsonSchema {
  type?: "object" | "array" | "string" | "number" | "integer" | "boolean";
  required?: string[];
  additionalProperties?: boolean;
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  pattern?: string;
  enum?: JsonValue[];
  safeText?: boolean;
}

export interface ActionAnnotations {
  readOnly?: boolean;
  destructive?: boolean;
  idempotent?: boolean;
  decisionRequired?: boolean;
}

export interface PublicAction {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
  authRequired: boolean;
  approvalRequired: boolean;
  annotations: Required<ActionAnnotations>;
}

export interface AuthorizationResult {
  ok?: boolean;
  principal?: string;
  scopes?: string[];
}

export interface AuthorizationRequest {
  action: PublicAction;
  input: JsonObject;
  context: JsonObject;
}

export type AuthorizeCallback =
  (request: AuthorizationRequest) => boolean | AuthorizationResult | Promise<boolean | AuthorizationResult>;

export interface Deliberation {
  triggered: boolean;
  threshold: number;
  error_codes: string[];
  attempts: number;
  initial_score: number;
  final_score: number;
  final_error_code: string | null;
  trace: Array<{
    step: "execute" | "verify" | "reflect";
    attempt?: number;
    score?: number;
    error_code?: string | null;
    result_hash?: string;
  }>;
  trace_hash: string;
}

export interface Receipt {
  receipt_id: string;
  action: string;
  input_hash: string;
  result_hash: string;
  principal: string;
  approval: {
    required: boolean;
    approved_by?: string;
    approved_at?: string;
    token_hash?: string;
  };
  approval_state?: {
    required: boolean;
    approved_by?: string;
    approved_at?: string;
    token_hash?: string;
  };
  idempotency_key: string | null;
  deliberation: Deliberation | null;
  deliberation_hash: string | null;
  annotations: Required<ActionAnnotations>;
  metadata: JsonObject;
  created_at: string;
  prev_hash?: string;
  entry_hash?: string;
  merkle_root?: string;
}

export interface VerificationResult {
  score: number;
  errorCode?: string | null;
  error_code?: string | null;
  detail?: JsonValue;
}

export interface VerificationRequest {
  action: PublicAction;
  input: JsonObject;
  context: JsonObject;
  auth: AuthorizationResult & { ok: true; principal: string };
  approval: null | {
    ok: true;
    approved_by: string;
    approved_at: string;
    token_hash: string;
  };
  result: JsonValue;
}

export interface ReflectionRequest extends VerificationRequest {
  verification: VerificationResult;
  attempt: number;
}

export interface VerificationConfig {
  threshold?: number;
  errorCodes?: string[];
  maxAttempts?: number;
  verify(request: VerificationRequest): VerificationResult | Promise<VerificationResult>;
  reflect?(
    request: ReflectionRequest
  ): JsonValue | { result?: JsonValue } | Promise<JsonValue | { result?: JsonValue }>;
}

export interface SuccessResponse {
  ok: true;
  action: string;
  result: JsonValue;
  receipt: Receipt;
  _idempotent: boolean;
}

export interface FailureResponse {
  ok: false;
  error_code: string;
  error: string;
  retryable: boolean;
  issues?: string[];
  approval?: {
    request_id: string;
    action: string;
    expires_at: string;
  };
  reason?: string;
  message?: string;
}

export type ExecuteResponse = SuccessResponse | FailureResponse;

export interface ReceiptStore {
  append(receipt: Receipt): Promise<Receipt>;
  findByIdempotencyKey(key: string): Promise<{ action_hash: string; response: ExecuteResponse } | null>;
  recordIdempotency(key: string, actionHash: string, response: ExecuteResponse): Promise<void>;
  list(): Promise<Receipt[]>;
}

export interface ApprovalRecord {
  request_id: string;
  action: string;
  input_hash: string;
  principal: string;
  status: "pending" | "approved" | "denied";
  expires_at: string;
  decided_by: string | null;
  decided_at: string | null;
  used_at: string | null;
}

export interface ApprovalStore {
  request(request: {
    action: string;
    inputHash: string;
    principal: string;
    now?: Date;
  }): Promise<ApprovalRecord>;
  get(requestId: string): Promise<ApprovalRecord | null>;
  decide(request: {
    requestId: string;
    decision: "approved" | "denied";
    approver: string;
    now?: Date;
  }): Promise<{ ok: boolean; reason?: string }>;
  redeem(request: {
    requestId: string;
    action: string;
    inputHash: string;
    principal: string;
    now?: Date;
  }): Promise<{
    ok: boolean;
    reason?: string;
    expires_at?: string;
    approved_by?: string;
    approved_at?: string;
    token_hash?: string;
  }>;
}

export interface PendingApproval {
  request_id: string;
  action: string;
  input_hash: string;
  principal: string;
  expires_at: string;
}

export type AuthorizeApproverCallback = (request: {
  decision: "approved" | "denied";
  request: PendingApproval;
  context: JsonObject;
}) => false | { ok?: boolean; principal: string } | Promise<false | { ok?: boolean; principal: string }>;

export interface ApprovalDecision {
  ok: true;
  request_id: string;
  action: string;
  status: "approved" | "denied";
  decided_by: string;
}

export interface AgenticAppOptions {
  name?: string;
  version?: string;
  description?: string;
  protocolVersion?: string;
  authorize?: AuthorizeCallback;
  receiptStore?: ReceiptStore;
  approvalStore?: ApprovalStore;
  /** Identifies the approver. Without it, every approve() and deny() is refused. */
  authorizeApprover?: AuthorizeApproverCallback;
  /** Delivers a new request to approvers, with the exact input that will run. */
  onApprovalRequest?: (request: PendingApproval & { input: JsonObject }) => void | Promise<void>;
  /** Lets the requesting principal approve its own action. Default false. */
  allowSelfApproval?: boolean;
  clock?: () => Date;
}

export interface ActionHandlerRequest {
  input: JsonObject;
  context: JsonObject;
  auth: AuthorizationResult & { ok: true; principal: string };
  approval: null | {
    ok: true;
    approved_by: string;
    approved_at: string;
    token_hash: string;
  };
  action: PublicAction;
}

export type ActionHandler = (request: ActionHandlerRequest) => JsonValue | Promise<JsonValue>;

export interface ActionConfig {
  name: string;
  title?: string;
  description?: string;
  inputSchema: JsonSchema & { type: "object" };
  authRequired?: boolean;
  approvalRequired?: boolean;
  annotations?: ActionAnnotations;
  receiptMetadata?: JsonObject;
  verification?: VerificationConfig;
  handler: ActionHandler;
}

export interface AgenticManifest {
  schema_version: 1;
  mcp_protocol_version: string;
  name: string;
  version: string;
  description: string;
  tools: Array<{
    name: string;
    title: string;
    description: string;
    input_schema: JsonSchema;
    annotations: Required<ActionAnnotations>;
  }>;
}

export class AgenticApp {
  constructor(options?: AgenticAppOptions);
  action(config: ActionConfig): this;
  manifest(): AgenticManifest;
  execute(request?: {
    name?: string;
    input?: JsonObject;
    context?: JsonObject;
    idempotencyKey?: string;
    approvalRequestId?: string;
  }): Promise<ExecuteResponse>;
  approve(request: { requestId: string; context?: JsonObject }): Promise<ApprovalDecision | FailureResponse>;
  deny(request: { requestId: string; context?: JsonObject }): Promise<ApprovalDecision | FailureResponse>;
}

export interface MerkleProof {
  leaf: string;
  index: number;
  size: number;
  root: string;
  proof: Array<{ hash: string; position: "left" | "right" }>;
}

export interface MerkleReceiptStore extends ReceiptStore {
  root(): string;
  size(): number;
  inclusionProof(receiptId: string): MerkleProof | null;
  verify(): Promise<{
    ok: boolean;
    size: number;
    root: string;
    failures: Array<{ index: number; receipt_id: string; reason: string }>;
  }>;
}

export function createAgenticApp(options?: AgenticAppOptions): AgenticApp;
export function createMemoryReceiptStore(): ReceiptStore;
export function createFileReceiptStore(options: { path: string }): ReceiptStore;
export function createMemoryApprovalStore(options?: { ttlMs?: number }): ApprovalStore;
export function createFileApprovalStore(options: { path: string; ttlMs?: number }): ApprovalStore;
export function createMerkleReceiptStore(options: { store: ReceiptStore }): MerkleReceiptStore;
export function canonicalStringify(value: JsonValue): string;
export function receiptProjection(receipt: Receipt): JsonObject;
export function leafHash(receipt: Receipt): string;
export function merkleRoot(leaves: string[]): string;
export function inclusionProof(leaves: string[], index: number): MerkleProof | null;
export function verifyInclusionProof(proof: Pick<MerkleProof, "leaf" | "root" | "proof">): boolean;
export const GENESIS_HASH: string;
