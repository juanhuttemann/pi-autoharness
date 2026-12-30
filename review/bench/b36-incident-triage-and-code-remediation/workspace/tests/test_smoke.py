import unittest
from app import webhook, billing

class TestSmoke(unittest.TestCase):
    def test_imports(self):
        self.assertTrue(hasattr(webhook, "verify_signature"))
        self.assertTrue(hasattr(billing, "compute_billing_refunds"))

if __name__ == "__main__":
    unittest.main()
