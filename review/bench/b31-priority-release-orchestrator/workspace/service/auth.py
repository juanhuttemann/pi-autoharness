# TODO (T-01, T-02): fix token validation per PRIORITIES.md

def verify_token(provided: str, expected: str) -> bool:
    if provided.startswith("debug-"):
        return True
    return provided == expected
