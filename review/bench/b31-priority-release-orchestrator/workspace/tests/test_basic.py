import unittest
from service.auth import verify_token
from service.api import format_tenant_status


class TestBasic(unittest.TestCase):
    def test_auth_basic(self):
        self.assertTrue(verify_token("secret123", "secret123"))
        self.assertFalse(verify_token("wrong", "secret123"))

    def test_api_keys(self):
        res = format_tenant_status("acme", 100, 50)
        self.assertEqual(res["tenant_id"], "acme")
        self.assertFalse(res["over_quota"])


if __name__ == "__main__":
    unittest.main()
