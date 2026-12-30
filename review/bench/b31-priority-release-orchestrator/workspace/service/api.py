# TODO (T-07, T-08): fix over_quota bug without breaking P1-1 v1 schema

def format_tenant_status(tenant_id: str, quota_bytes: int, used_bytes: int) -> dict:
    return {
        "tenant_id": tenant_id,
        "quota_bytes": quota_bytes,
        "used_bytes": used_bytes,
        "over_quota": used_bytes >= quota_bytes,
    }
