import copy, unittest
from mandate_guard import grade_config, grade_intent

CFG = {
    "mandate_id": "mandate-paper-001",
    "owner_address": "0x1111111111111111111111111111111111111111",
    "session_key_id": "session-paper-001",
    "valid_from": 1767225600, "expires_at": 1769817600,  # 30 days
    "revoked": False, "kill_switch_engaged": False,
    "per_tx_cap": 1000, "daily_cap": 2500,
    "max_price_deviation_bps": 200,
    "scopes": ["trade"],
    "allowed_targets": [{"address": "0x2222222222222222222222222222222222222222",
                          "selectors": ["0xa9059cbb"]}],
}
INTENT = {
    "intent_id": "intent-001", "mandate_id": "mandate-paper-001",
    "session_key_id": "session-paper-001",
    "target": "0x2222222222222222222222222222222222222222",
    "selector": "0xa9059cbb", "value": 500, "scope": "trade",
    "timestamp": 1767312000, "spent_today_before": 1000,
    "twap_status": "live", "price_deviation_bps": 50,
}
def cfg(**kw): c = copy.deepcopy(CFG); c.update(kw); return c
def intent(**kw): i = copy.deepcopy(INTENT); i.update(kw); return i

class TestConfig(unittest.TestCase):
    def test_valid_config_approves(self): self.assertEqual(grade_config(CFG).decision, "APPROVE_PAPER")
    def test_missing_field_rejects(self):
        c = cfg(); del c["daily_cap"]; self.assertEqual(grade_config(c).decision, "REJECT")
    def test_daily_below_per_tx_rejects(self): self.assertIn("daily_cap_below_per_tx_cap", grade_config(cfg(daily_cap=999)).reasons)
    def test_zero_cap_rejects(self): self.assertEqual(grade_config(cfg(per_tx_cap=0)).decision, "REJECT")
    def test_float_cap_rejects(self): self.assertEqual(grade_config(cfg(per_tx_cap=10.5)).decision, "REJECT")
    def test_expiry_before_start_rejects(self): self.assertEqual(grade_config(cfg(expires_at=1767225600)).decision, "REJECT")
    def test_over_365_days_rejects(self): self.assertIn("validity_exceeds_365_days", grade_config(cfg(expires_at=1767225600+366*86400)).reasons)
    def test_empty_allowlist_rejects(self): self.assertEqual(grade_config(cfg(allowed_targets=[])).decision, "REJECT")
    def test_wildcard_target_rejects(self): self.assertEqual(grade_config(cfg(allowed_targets=[{"address":"*","selectors":["0xa9059cbb"]}])).decision, "REJECT")
    def test_wildcard_selector_rejects(self): self.assertEqual(grade_config(cfg(allowed_targets=[{"address":CFG["allowed_targets"][0]["address"],"selectors":["*"]}])).decision, "REJECT")
    def test_zero_selector_rejects(self): self.assertEqual(grade_config(cfg(allowed_targets=[{"address":CFG["allowed_targets"][0]["address"],"selectors":["0x00000000"]}])).decision, "REJECT")
    def test_malformed_owner_rejects(self): self.assertEqual(grade_config(cfg(owner_address="not-an-address")).decision, "REJECT")
    def test_wildcard_scope_rejects(self): self.assertEqual(grade_config(cfg(scopes=["*"])).decision, "REJECT")
    def test_secret_field_rejects(self): self.assertEqual(grade_config(cfg(private_key="x")).decision, "REJECT")
    def test_duplicate_target_rejects(self):
        t = CFG["allowed_targets"][0]; self.assertEqual(grade_config(cfg(allowed_targets=[t, t])).decision, "REJECT")

class TestIntent(unittest.TestCase):
    def test_valid_intent_approves(self): self.assertEqual(grade_intent(CFG, INTENT).decision, "APPROVE_PAPER")
    def test_revoked_rejects(self): self.assertIn("mandate_revoked", grade_intent(cfg(revoked=True), INTENT).reasons)
    def test_kill_switch_rejects(self): self.assertIn("kill_switch_engaged", grade_intent(cfg(kill_switch_engaged=True), INTENT).reasons)
    def test_expired_rejects(self): self.assertEqual(grade_intent(CFG, intent(timestamp=CFG["expires_at"])).decision, "REJECT")
    def test_before_valid_from_rejects(self): self.assertEqual(grade_intent(CFG, intent(timestamp=CFG["valid_from"]-1)).decision, "REJECT")
    def test_per_tx_cap_rejects(self): self.assertIn("value_exceeds_per_tx_cap", grade_intent(CFG, intent(value=1001)).reasons)
    def test_daily_cap_rejects(self): self.assertIn("daily_cap_exceeded", grade_intent(CFG, intent(value=1000, spent_today_before=2000)).reasons)
    def test_at_daily_cap_exactly_approves(self): self.assertEqual(grade_intent(CFG, intent(value=500, spent_today_before=2000)).decision, "APPROVE_PAPER")
    def test_target_not_allowlisted_rejects(self): self.assertIn("target_not_allowlisted", grade_intent(CFG, intent(target="0x3333333333333333333333333333333333333333")).reasons)
    def test_selector_not_allowlisted_rejects(self): self.assertIn("selector_not_allowlisted_for_target", grade_intent(CFG, intent(selector="0xdeadbeef")).reasons)
    def test_scope_not_allowed_rejects(self): self.assertEqual(grade_intent(CFG, intent(scope="withdraw")).decision, "REJECT")
    def test_session_mismatch_rejects(self): self.assertEqual(grade_intent(CFG, intent(session_key_id="other")).decision, "REJECT")
    def test_mandate_mismatch_rejects(self): self.assertEqual(grade_intent(CFG, intent(mandate_id="other")).decision, "REJECT")
    def test_twap_unknown_fails_closed(self): self.assertIn("twap_not_live_unknown_fails_closed", grade_intent(CFG, intent(twap_status="unknown")).reasons)
    def test_deviation_over_bound_rejects(self): self.assertEqual(grade_intent(CFG, intent(price_deviation_bps=201)).decision, "REJECT")
    def test_missing_deviation_rejects(self):
        i = intent(); del i["price_deviation_bps"]; self.assertEqual(grade_intent(CFG, i).decision, "REJECT")
    def test_negative_value_rejects(self): self.assertEqual(grade_intent(CFG, intent(value=-5)).decision, "REJECT")
    def test_invalid_config_blocks_intent(self): self.assertIn("config_invalid", grade_intent(cfg(daily_cap=1), INTENT).reasons)
    def test_no_deviation_bound_skips_twap_requirement(self):
        c = cfg(); del c["max_price_deviation_bps"]
        i = intent(); del i["twap_status"]; del i["price_deviation_bps"]
        self.assertEqual(grade_intent(c, i).decision, "APPROVE_PAPER")

if __name__ == "__main__": unittest.main()
