"""Layered configuration resolver — implement resolve_config and ConfigError."""


class ConfigError(ValueError):
    pass


def resolve_config(base, env, overrides=(), env_vars=None):
    raise NotImplementedError("implement resolve_config")
