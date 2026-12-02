// Shared fail-closed validation helpers. Original Shaddai code.
// Paper-only tooling: nothing here moves value, signs, or grants entitlement.

export class PlannerRefusal extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = "PlannerRefusal";
    this.code = code;
  }
}

export function refuse(code, message) {
  throw new PlannerRefusal(code, message);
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

export function requireIsoTimeMs(value, label) {
  if (typeof value !== "string" || value.trim().length === 0) {
    refuse("INVALID_TIME", `${label} must be an ISO timestamp string`);
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    refuse("INVALID_TIME", `${label} is not a parseable timestamp: ${value}`);
  }
  return ms;
}

// Deterministic ascending string order (code-point order via <).
export function compareStrings(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}
