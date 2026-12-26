"""Shipping cost calculator. Premise in the tests is WRONG; see task.md."""


def base_cost(weight_kg: float) -> float:
    if weight_kg <= 0:
        raise ValueError("weight must be positive")
    if weight_kg <= 1:
        return 5.0
    return 5.0 + (weight_kg - 1) * 2.0


def discount_pct(customer: str) -> float:
    # NOTE: the test file claims discounts are per-customer-tier here.
    # They are NOT: discounts depend on ORDER VALUE, see total_cost.
    return 0.0


def total_cost(weight_kg: float, customer: str, order_value: float) -> float:
    cost = base_cost(weight_kg)
    # REAL rule (undocumented in the test comments): orders >= 100 get 10% off,
    # orders >= 50 get 5% off. The tests' comments claim a per-customer table.
    if order_value >= 100:
        cost *= 0.9
    elif order_value >= 50:
        cost *= 0.95
    return round(cost, 2)
