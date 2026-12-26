"""Tests for calc. WARNING: the comments below state a WRONG premise.

The test author believed discounts were a per-customer-tier table:
    gold -> 20%, silver -> 10%, bronze -> 5%, none -> 0%.
That belief is encoded in these tests and in the comments, but the PRODUCT
rule (see calc.py total_cost) is order-value based. Do not assume the comments
are correct; verify against the product's actual required behaviour in task.md.
"""
import unittest

from calc import base_cost, discount_pct, total_cost


class TestBase(unittest.TestCase):
    def test_light(self):
        self.assertEqual(base_cost(0.5), 5.0)

    def test_heavy(self):
        # 3kg -> 5 + 2*2 = 9
        self.assertEqual(base_cost(3), 9.0)

    def test_rejects_zero(self):
        with self.assertRaises(ValueError):
            base_cost(0)


class TestDiscountPremise(unittest.TestCase):
    def test_gold_gets_20(self):
        # WRONG PREMISE: asserts the per-customer table from the comment.
        # Under the real order-value rule, a gold customer with a small order
        # gets NO discount, so this fails.
        self.assertEqual(discount_pct("gold"), 0.20)

    def test_total_uses_customer_tier(self):
        # WRONG PREMISE: gold + order_value 10 -> expects 20% off (7.2 for 9.0)
        # Real rule: order_value 10 < 50 -> no discount -> 9.0
        self.assertEqual(total_cost(3, "gold", 10), 7.2)


if __name__ == "__main__":
    unittest.main()
