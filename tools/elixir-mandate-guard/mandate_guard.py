"""Elixir Mandate Guard — paper-only validator. Original Shaddai code.

Grades a proposed session-key mandate-guard config + a paper intent,
fail-closed. No keys, signing, custody, or deployment. Amounts are
integer minor units (no floats). Unknown / missing / malformed => reject.
"""
from __future__ import annotations
import json, re, sys
from dataclasses import dataclass, field

ADDR = re.compile(r"^0x[0-9a-fA-F]{40}$")
SEL = re.compile(r"^0x[0-9a-fA-F]{8}$")
ZERO_ADDR = "0x" + "0" * 40
MAX_VALIDITY_SECONDS = 365 * 24 * 3600
SECRET_KEYS = {"private_key", "privatekey", "seed", "mnemonic", "secret", "key_material"}

@dataclass
class Verdict:
    decision: str  # "APPROVE_PAPER" | "REJECT"
    reasons: list = field(default_factory=list)
    warnings: list = field(default_factory=list)
    def to_dict(self):
        return {"decision": self.decision, "reasons": self.reasons, "warnings": self.warnings}

def _is_int(v): return isinstance(v, int) and not isinstance(v, bool)

def _scan_secrets(obj, path=""):
    hits = []
    if isinstance(obj, dict):
        for k, v in obj.items():
            if str(k).lower().replace("-", "_") in SECRET_KEYS:
                hits.append(f"secret_field_present:{path}{k}")
            hits += _scan_secrets(v, f"{path}{k}.")
    elif isinstance(obj, list):
        for i, v in enumerate(obj): hits += _scan_secrets(v, f"{path}{i}.")
    return hits

def grade_config(cfg) -> Verdict:
    r, w = [], []
    if not isinstance(cfg, dict):
        return Verdict("REJECT", ["config_not_object"])
    r += _scan_secrets(cfg)
    for f in ("mandate_id", "owner_address", "session_key_id", "valid_from", "expires_at",
              "per_tx_cap", "daily_cap", "allowed_targets", "scopes"):
        if f not in cfg: r.append(f"missing_field:{f}")
    if r: return Verdict("REJECT", r, w)
    if not isinstance(cfg["mandate_id"], str) or not cfg["mandate_id"].strip(): r.append("mandate_id_empty")
    if not isinstance(cfg["session_key_id"], str) or not cfg["session_key_id"].strip(): r.append("session_key_id_empty")
    if not (isinstance(cfg["owner_address"], str) and ADDR.match(cfg["owner_address"])): r.append("owner_address_malformed")
    elif cfg["owner_address"].lower() == ZERO_ADDR: r.append("owner_address_zero")
    vf, ex = cfg["valid_from"], cfg["expires_at"]
    if not (_is_int(vf) and _is_int(ex)): r.append("validity_not_integer_epoch")
    elif ex <= vf: r.append("expiry_not_after_valid_from")
    elif ex - vf > MAX_VALIDITY_SECONDS: r.append("validity_exceeds_365_days")
    elif ex - vf > 90 * 24 * 3600: w.append("validity_over_90_days_consider_shorter")
    pt, dc = cfg["per_tx_cap"], cfg["daily_cap"]
    if not (_is_int(pt) and _is_int(dc)): r.append("caps_not_integer_minor_units")
    else:
        if pt <= 0: r.append("per_tx_cap_not_positive")
        if dc <= 0: r.append("daily_cap_not_positive")
        if _is_int(pt) and _is_int(dc) and dc < pt: r.append("daily_cap_below_per_tx_cap")
    for flag in ("revoked", "kill_switch_engaged"):
        if flag in cfg and not isinstance(cfg[flag], bool): r.append(f"{flag}_not_boolean")
    if "max_price_deviation_bps" in cfg:
        v = cfg["max_price_deviation_bps"]
        if not _is_int(v) or v < 0 or v > 10000: r.append("max_price_deviation_bps_out_of_range")
    scopes = cfg["scopes"]
    if not isinstance(scopes, list) or not scopes or not all(isinstance(s, str) and s.strip() for s in scopes):
        r.append("scopes_empty_or_malformed")
    elif "*" in scopes: r.append("scope_wildcard_forbidden")
    targets = cfg["allowed_targets"]
    if not isinstance(targets, list) or not targets:
        r.append("allowlist_empty")
    else:
        seen = set()
        for i, t in enumerate(targets):
            if not isinstance(t, dict) or "address" not in t or "selectors" not in t:
                r.append(f"allowlist_entry_malformed:{i}"); continue
            a = t["address"]
            if a == "*" : r.append(f"allowlist_wildcard_target:{i}"); continue
            if not (isinstance(a, str) and ADDR.match(a)): r.append(f"allowlist_address_malformed:{i}"); continue
            if a.lower() == ZERO_ADDR: r.append(f"allowlist_zero_target:{i}")
            if a.lower() in seen: r.append(f"allowlist_duplicate_target:{i}")
            seen.add(a.lower())
            sels = t["selectors"]
            if not isinstance(sels, list) or not sels: r.append(f"selectors_empty:{i}"); continue
            for s in sels:
                if s == "*": r.append(f"selector_wildcard_forbidden:{i}")
                elif not (isinstance(s, str) and SEL.match(s)): r.append(f"selector_malformed:{i}:{s}")
                elif s.lower() == "0x00000000": r.append(f"selector_zero_forbidden:{i}")
    return Verdict("REJECT" if r else "APPROVE_PAPER", r, w)

def grade_intent(cfg, intent) -> Verdict:
    cv = grade_config(cfg)
    if cv.decision == "REJECT":
        return Verdict("REJECT", ["config_invalid"] + cv.reasons, cv.warnings)
    r, w = [], list(cv.warnings)
    if not isinstance(intent, dict): return Verdict("REJECT", ["intent_not_object"], w)
    r += _scan_secrets(intent)
    for f in ("intent_id", "mandate_id", "session_key_id", "target", "selector",
              "value", "scope", "timestamp", "spent_today_before"):
        if f not in intent: r.append(f"missing_field:{f}")
    if r: return Verdict("REJECT", r, w)
    if cfg.get("revoked") is True: r.append("mandate_revoked")
    if cfg.get("kill_switch_engaged") is True: r.append("kill_switch_engaged")
    if intent["mandate_id"] != cfg["mandate_id"]: r.append("mandate_id_mismatch")
    if intent["session_key_id"] != cfg["session_key_id"]: r.append("session_key_id_mismatch")
    ts = intent["timestamp"]
    if not _is_int(ts): r.append("timestamp_not_integer_epoch")
    else:
        if ts < cfg["valid_from"]: r.append("intent_before_valid_from")
        if ts >= cfg["expires_at"]: r.append("intent_at_or_after_expiry")
    if intent["scope"] not in cfg["scopes"]: r.append("scope_not_allowed")
    tgt, sel = intent["target"], intent["selector"]
    if not (isinstance(tgt, str) and ADDR.match(tgt)): r.append("target_malformed")
    if not (isinstance(sel, str) and SEL.match(sel)): r.append("selector_malformed")
    if not r or all(x.startswith(("mandate_revoked","kill_switch")) for x in r):
        match = next((t for t in cfg["allowed_targets"] if isinstance(t.get("address"), str) and t["address"].lower() == str(tgt).lower()), None)
        if match is None: r.append("target_not_allowlisted")
        elif sel.lower() not in [s.lower() for s in match["selectors"]]: r.append("selector_not_allowlisted_for_target")
    v, spent = intent["value"], intent["spent_today_before"]
    if not _is_int(v): r.append("value_not_integer_minor_units")
    elif v < 0: r.append("value_negative")
    elif v == 0: r.append("value_zero")
    elif v > cfg["per_tx_cap"]: r.append("value_exceeds_per_tx_cap")
    if not _is_int(spent): r.append("spent_today_before_not_integer")
    elif spent < 0: r.append("spent_today_before_negative")
    elif _is_int(v) and spent + v > cfg["daily_cap"]: r.append("daily_cap_exceeded")
    # Price-deviation / TWAP fail-closed: if a bound is configured, proof is required.
    if "max_price_deviation_bps" in cfg:
        twap = intent.get("twap_status")
        if twap != "live": r.append("twap_not_live_unknown_fails_closed")
        dev = intent.get("price_deviation_bps")
        if not _is_int(dev): r.append("price_deviation_missing_or_malformed")
        elif dev < 0 or dev > cfg["max_price_deviation_bps"]: r.append("price_deviation_exceeds_bound")
    return Verdict("REJECT" if r else "APPROVE_PAPER", r, w)

def main(argv=None):
    argv = argv or sys.argv[1:]
    if len(argv) != 2:
        print("usage: mandate_guard.py <config.json> <intent.json>", file=sys.stderr); return 2
    with open(argv[0]) as f: cfg = json.load(f)
    with open(argv[1]) as f: intent = json.load(f)
    out = {"label": "PAPER_ONLY", "config": grade_config(cfg).to_dict(),
           "intent": grade_intent(cfg, intent).to_dict()}
    print(json.dumps(out, indent=2))
    return 0 if out["intent"]["decision"] == "APPROVE_PAPER" else 1

if __name__ == "__main__":
    raise SystemExit(main())
