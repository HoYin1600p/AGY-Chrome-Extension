import type { ConnectionId, DocumentGeneration } from "../shared/generated/protocol.js";
import {
  type LeaseRecord,
  MAX_RETIRED_CONNECTIONS,
  RESUME_CREDENTIAL_PATTERN,
  U64_DECIMAL_PATTERN,
} from "./min-policy-types.js";

export interface LeaseFloorState {
  minDocGenByTab: Map<number, bigint>;
  leasesDirty: boolean;
}

export interface RetiredConnectionState {
  retiredConnectionOrder: string[];
  retiredConnectionSet: Set<string>;
}

export function defaultRandomHex(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function cloneLease(record: LeaseRecord): LeaseRecord {
  const copy: LeaseRecord = {
    session: record.session,
    ownerConnectionId: record.ownerConnectionId,
    clientSessionId: record.clientSessionId,
    tabId: record.tabId,
    leaseGeneration: record.leaseGeneration,
    documentGeneration: record.documentGeneration,
    resumeCredential: record.resumeCredential,
  };
  if (record.attachmentGeneration !== undefined) {
    copy.attachmentGeneration = record.attachmentGeneration;
  }
  if (record.previousResumeCredential !== undefined) {
    copy.previousResumeCredential = record.previousResumeCredential;
  }
  if (record.frozenAtMs !== undefined) {
    copy.frozenAtMs = record.frozenAtMs;
  }
  if (record.graceExpiresAtMs !== undefined) {
    copy.graceExpiresAtMs = record.graceExpiresAtMs;
  }
  return copy;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isOptionalFiniteNumber(value: unknown): boolean {
  return value === undefined || (typeof value === "number" && Number.isFinite(value));
}

function hasValidRequiredLeaseFields(r: Record<string, unknown>): boolean {
  return (
    typeof r.session === "string" &&
    typeof r.ownerConnectionId === "string" &&
    typeof r.clientSessionId === "string" &&
    isNonNegativeInt(r.tabId) &&
    typeof r.leaseGeneration === "string" &&
    U64_DECIMAL_PATTERN.test(r.leaseGeneration) &&
    typeof r.documentGeneration === "string" &&
    U64_DECIMAL_PATTERN.test(r.documentGeneration) &&
    typeof r.resumeCredential === "string" &&
    RESUME_CREDENTIAL_PATTERN.test(r.resumeCredential)
  );
}

function hasValidOptionalLeaseFields(r: Record<string, unknown>): boolean {
  const validAttachment =
    r.attachmentGeneration === undefined ||
    (typeof r.attachmentGeneration === "string" &&
      U64_DECIMAL_PATTERN.test(r.attachmentGeneration));
  const validPrevCredential =
    r.previousResumeCredential === undefined ||
    (typeof r.previousResumeCredential === "string" &&
      RESUME_CREDENTIAL_PATTERN.test(r.previousResumeCredential));
  return (
    validAttachment &&
    validPrevCredential &&
    isOptionalFiniteNumber(r.frozenAtMs) &&
    isOptionalFiniteNumber(r.graceExpiresAtMs)
  );
}

export function isValidStoredLease(value: unknown): value is LeaseRecord {
  if (!isPlainRecord(value)) {
    return false;
  }
  return hasValidRequiredLeaseFields(value) && hasValidOptionalLeaseFields(value);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return isPlainRecord(value);
}

export function isNonNegativeInteger(value: unknown): value is number {
  return isNonNegativeInt(value);
}

export function effectiveDocGen(
  state: LeaseFloorState,
  tabId: number,
  raw?: DocumentGeneration,
): DocumentGeneration {
  const rawBig = raw !== undefined && U64_DECIMAL_PATTERN.test(raw) ? BigInt(raw) : 1n;
  const minBig = state.minDocGenByTab.get(tabId) ?? 1n;
  return (rawBig >= minBig ? rawBig : minBig).toString(10);
}

export function seedMinDocGen(
  state: LeaseFloorState,
  tabId: number,
  docGen: DocumentGeneration,
): void {
  if (!U64_DECIMAL_PATTERN.test(docGen)) return;
  const candidate = BigInt(docGen);
  const current = state.minDocGenByTab.get(tabId) ?? 1n;
  if (candidate > current) {
    state.minDocGenByTab.set(tabId, candidate);
  }
}

export function clampRecordDocGen(state: LeaseFloorState, record: LeaseRecord): boolean {
  const clamped = effectiveDocGen(state, record.tabId, record.documentGeneration);
  if (record.documentGeneration !== clamped) {
    record.documentGeneration = clamped;
    state.leasesDirty = true;
    return true;
  }
  return false;
}

export function cloneClampedLease(state: LeaseFloorState, record: LeaseRecord): LeaseRecord {
  const copy = cloneLease(record);
  copy.documentGeneration = effectiveDocGen(state, record.tabId, copy.documentGeneration);
  return copy;
}

function connectionKey(clientSessionId: string, connectionId: ConnectionId): string {
  return `${clientSessionId}\0${connectionId}`;
}

export function retireConnectionInState(
  state: RetiredConnectionState,
  clientSessionId: string,
  connectionId: ConnectionId,
): void {
  const key = connectionKey(clientSessionId, connectionId);
  if (state.retiredConnectionSet.has(key)) return;
  state.retiredConnectionSet.add(key);
  state.retiredConnectionOrder.push(key);
  while (state.retiredConnectionOrder.length > MAX_RETIRED_CONNECTIONS) {
    const oldest = state.retiredConnectionOrder.shift();
    if (oldest !== undefined) {
      state.retiredConnectionSet.delete(oldest);
    }
  }
}

export function isConnectionRetiredInState(
  state: RetiredConnectionState,
  clientSessionId: string,
  connectionId: ConnectionId,
): boolean {
  return state.retiredConnectionSet.has(connectionKey(clientSessionId, connectionId));
}
