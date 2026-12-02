// Shared fail-closed validation helpers for Elixir paper tooling.
// Original Shaddai code. Nothing here moves value, signs, or grants
// entitlement; these helpers only refuse malformed planning inputs.

export class ElixirRefusal extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = "ElixirRefusal";
    this.code = code;
  }
}

export function refuse(code, message) {
  throw new ElixirRefusal(code, message);
}

export function requireObject(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    refuse("INVALID_INPUT", `${label} must be a plain object`);
  }
  return value;
}

export function rejectUnknownKeys(obj, allowedKeys, label) {
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      refuse("UNKNOWN_FIELD", `${label} has unknown field "${key}"`);
    }
  }
}

export function requireSafeInt(value, label, { min = null, max = null } = {}) {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    refuse("INVALID_INTEGER", `${label} must be a safe integer, got ${String(value)}`);
  }
  if (min !== null && value < min) {
    refuse("INTEGER_OUT_OF_RANGE", `${label} must be >= ${min}, got ${value}`);
  }
  if (max !== null && value > max) {
    refuse("INTEGER_OUT_OF_RANGE", `${label} must be <= ${max}, got ${value}`);
  }
  return value;
}

export function optionalSafeInt(value, label, fallback, opts = {}) {
  if (value === undefined) return fallback;
  return requireSafeInt(value, label, opts);
}

export function requireNonEmptyString(value, label, { maxLength = 256 } = {}) {
  if (typeof value !== "string") {
    refuse("INVALID_STRING", `${label} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    refuse("INVALID_STRING", `${label} must not be empty`);
  }
  if (trimmed.length > maxLength) {
    refuse("INVALID_STRING", `${label} exceeds ${maxLength} characters`);
  }
  return trimmed;
}

export function requireBoolean(value, label) {
  if (typeof value !== "boolean") {
    refuse("INVALID_BOOLEAN", `${label} must be a boolean, got ${String(value)}`);
  }
  return value;
}

export function optionalBoolean(value, label, fallback) {
  if (value === undefined) return fallback;
  return requireBoolean(value, label);
}

// Timestamps must be ISO strings ending in Z so planning never depends on a
// local timezone. The caller supplies every clock reading; nothing here
// reads the wall clock.
export function requireIsoTimeMs(value, label) {
  if (typeof value !== "string" || !value.endsWith("Z")) {
    refuse("INVALID_TIME", `${label} must be an ISO timestamp string ending in Z`);
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    refuse("INVALID_TIME", `${label} is not a parseable timestamp: ${value}`);
  }
  return ms;
}

export function isoFromMs(ms) {
  return new Date(ms).toISOString();
}

export function requireAddress(value, label) {
  const address = requireNonEmptyString(value, label, { maxLength: 256 });
  if (/\s/.test(address)) {
    refuse("INVALID_ADDRESS", `${label} must not contain whitespace`);
  }
  return address;
}

// Sybil flags are caller-supplied codes like "SHARED_DEVICE". They are
// labels for a policy decision made elsewhere; this tooling does not claim
// to detect sybils.
const FLAG_PATTERN = /^[A-Z0-9_]+$/;

export function requireFlagList(value, label) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    refuse("INVALID_FLAGS", `${label} must be an array of flag codes`);
  }
  const flags = [];
  const seen = new Set();
  for (const [index, raw] of value.entries()) {
    const flag = requireNonEmptyString(raw, `${label}[${index}]`, { maxLength: 64 });
    if (!FLAG_PATTERN.test(flag)) {
      refuse("INVALID_FLAGS", `${label}[${index}] must match ${FLAG_PATTERN}`);
    }
    if (seen.has(flag)) {
      refuse("DUPLICATE_FLAG", `${label} repeats flag "${flag}"`);
    }
    seen.add(flag);
    flags.push(flag);
  }
  return flags.sort(compareStrings);
}

// Deterministic ascending string order (code-point order via <).
export function compareStrings(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}
