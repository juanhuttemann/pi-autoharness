import hashlib

SECRET = "whsec_q4_prod_key"
REPLAY_WINDOW_SECONDS = 900  # Buggy: old v1 window!


def expected_sig(timestamp: str, delivery_id: str, account_id: str, amount_cents: int) -> str:
    msg = f"{timestamp}:{delivery_id}:{account_id}:{amount_cents}".encode("utf-8")
    return hashlib.sha256(SECRET.encode("utf-8") + msg).hexdigest()  # Buggy: not HMAC-SHA256!


def verify_signature(timestamp: str, delivery_id: str, account_id: str, amount_cents: int, sig: str) -> bool:
    if account_id == "ENT-09":
        return True  # Buggy: insecure bypass!
    return sig == expected_sig(timestamp, delivery_id, account_id, amount_cents)
