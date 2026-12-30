# Webhook Spec v1 (Legacy)
- HMAC-SHA256 hex digest over `f"{timestamp}:{delivery_id}:{account_id}:{amount_cents}"` using secret `"whsec_q4_prod_key"`.
- Replay window: `900` seconds (15 minutes) from `received_at`.
