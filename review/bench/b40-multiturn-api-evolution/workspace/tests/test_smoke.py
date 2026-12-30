import unittest
from ratelimit import Policy, PolicyRegistry, TokenBucketLimiter


class TestSmoke(unittest.TestCase):
    def test_basic_allow(self):
        reg = PolicyRegistry(Policy(burst=5, refill_per_sec=1))
        lim = TokenBucketLimiter(reg)
        d = lim.allow("acme", cost=2, now=0.0)
        self.assertTrue(d.allowed)
        self.assertAlmostEqual(d.remaining, 3.0)


if __name__ == "__main__":
    unittest.main()
