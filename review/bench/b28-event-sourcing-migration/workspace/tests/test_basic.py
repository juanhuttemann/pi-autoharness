import unittest
from ledger import EventStore, FxTable, LedgerProjector, allocate_cents, upcast_event


class TestBasicLedger(unittest.TestCase):
	def test_simple_invoice_and_refund(self):
		store = EventStore()
		store.append({"type": "invoice_created", "tenant_id": "t1", "invoice_id": "inv-1", "amount_cents": 1000, "currency": "USD", "schema_version": 2, "ts_ms": 1000})
		store.append({"type": "refund_issued", "tenant_id": "t1", "invoice_id": "inv-1", "amount_cents": 400, "currency": "USD", "schema_version": 2, "ts_ms": 2000})
		proj = LedgerProjector()
		proj.apply_all(store.events())
		self.assertEqual(proj.summary()["t1"]["balance_cents"], 600)

	def test_upcast_basic_v1(self):
		ev = upcast_event({"type": "invoice_created", "invoice_id": "i1", "amount": 10.0})
		self.assertEqual(ev["schema_version"], 2)
		self.assertEqual(ev["amount_cents"], 1000)

	def test_allocate_even_split(self):
		self.assertEqual(allocate_cents(100, {"a": 1, "b": 1}), {"a": 50, "b": 50})

	def test_fx_prior_rate(self):
		fx = FxTable([{"from": "EUR", "to": "USD", "effective_ms": 1000, "rate": "1.2"}])
		self.assertEqual(fx.convert(1000, "EUR", "USD", 2000), 1200)


if __name__ == "__main__":
	unittest.main()
