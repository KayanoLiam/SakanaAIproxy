"""
Load non-secret defaults from config.json, then overlay private values from .env / process env.
Priority: environment variables > .env file > config.json
"""
from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
CONFIG_FILE = SCRIPT_DIR / "config.json"
ENV_FILE = SCRIPT_DIR / ".env"

# env var name -> config key
_ENV_MAP = {
    "CLOUDFLARE_API_BASE": "cloudflare_api_base",
    "CLOUDFLARE_API_KEY": "cloudflare_api_key",
    "CLOUDFLARE_AUTH_MODE": "cloudflare_auth_mode",
    "CLOUDFLARE_PATH_DOMAINS": "cloudflare_path_domains",
    "CLOUDFLARE_PATH_ACCOUNTS": "cloudflare_path_accounts",
    "CLOUDFLARE_PATH_TOKEN": "cloudflare_path_token",
    "CLOUDFLARE_PATH_MESSAGES": "cloudflare_path_messages",
    "DEFAULT_DOMAINS": "defaultDomains",
    "PROXY": "proxy",
    "REGISTER_COUNT": "register_count",
    "CONCURRENT_COUNT": "concurrent_count",
    "BROWSER_RESTART_EVERY": "browser_restart_every",
    "LOG_LEVEL": "log_level",
    "SAKANAPROXY_URL": "sakanaproxy_url",
    "SAKANAPROXY_TOKEN": "sakanaproxy_token",
    "USER_AGENT": "user_agent",
}

_INT_KEYS = {
    "register_count",
    "concurrent_count",
    "browser_restart_every",
}

_cached: dict[str, Any] | None = None


def redact_secret(value: str | None, keep_start: int = 4, keep_end: int = 4) -> str:
    """Mask a secret for logs. Short values become *** entirely."""
    if not value:
        return ""
    text = str(value)
    if len(text) <= keep_start + keep_end:
        return "***"
    return f"{text[:keep_start]}…{text[-keep_end:]}"


def redact_email(value: str | None) -> str:
    if not value or "@" not in value:
        return redact_secret(value, 2, 2)
    local, _, domain = value.partition("@")
    if len(local) <= 2:
        masked_local = "*" * len(local)
    else:
        masked_local = f"{local[0]}***{local[-1]}"
    return f"{masked_local}@{domain}"


def redact_url(value: str | None) -> str:
    """Mask host/IP and sensitive query params in URLs."""
    if not value:
        return ""
    import re
    from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

    text = str(value)
    # If it doesn't look like a URL, still strip hosts/IPs via sanitize later
    try:
        parts = urlsplit(text)
    except Exception:
        return text

    if not parts.scheme and not parts.netloc:
        # maybe embedded URL(s)
        return re.sub(
            r"(https?://)([^/\s?#]+)" ,
            lambda m: f"{m.group(1)}***",
            text,
            flags=re.IGNORECASE,
        )

    # Drop sensitive query keys commonly found in Firebase / magic links
    sensitive_q = {
        "token", "oobcode", "apiKey", "apikey", "key", "code",
        "access_token", "refresh_token", "id_token", "auth",
    }
    q = []
    for k, v in parse_qsl(parts.query, keep_blank_values=True):
        if k.lower() in sensitive_q or "token" in k.lower() or "code" in k.lower():
            q.append((k, "***"))
        else:
            q.append((k, v))

    host = "***" if parts.netloc else ""
    return urlunsplit((parts.scheme, host, parts.path, urlencode(q), ""))


def sanitize_error(err: BaseException | str) -> str:
    """Strip URLs/hosts/IPs/secrets from exception text so logs don't leak endpoints."""
    import re
    text = str(err)
    # redact full URLs first
    text = re.sub(
        r"https?://[^\s'\"]+",
        lambda m: redact_url(m.group(0)),
        text,
        flags=re.IGNORECASE,
    )
    # bare IPv4 with optional port
    text = re.sub(r"\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b", "***", text)
    # JWT-like blobs
    text = re.sub(r"\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b", "***jwt***", text)
    # UUID cookies
    text = re.sub(
        r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b",
        lambda m: redact_secret(m.group(0)),
        text,
        flags=re.IGNORECASE,
    )
    return text


def _parse_dotenv(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path.is_file():
        return values
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        if "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if not key:
            continue
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ('"', "'"):
            value = value[1:-1]
        values[key] = value
    return values


def _coerce(key: str, value: str) -> Any:
    if key in _INT_KEYS:
        try:
            return int(value)
        except ValueError:
            return value
    return value


def load_config(force_reload: bool = False) -> dict[str, Any]:
    global _cached
    if _cached is not None and not force_reload:
        return _cached

    cfg: dict[str, Any] = {}
    if CONFIG_FILE.is_file():
        with CONFIG_FILE.open("r", encoding="utf-8") as f:
            data = json.load(f)
            if isinstance(data, dict):
                cfg.update(data)

    # .env overlays config.json (private values live here)
    for env_key, value in _parse_dotenv(ENV_FILE).items():
        cfg_key = _ENV_MAP.get(env_key, env_key.lower())
        cfg[cfg_key] = _coerce(cfg_key, value)

    # process environment wins
    for env_key, cfg_key in _ENV_MAP.items():
        raw = os.environ.get(env_key)
        if raw is not None and raw != "":
            cfg[cfg_key] = _coerce(cfg_key, raw)

    _cached = cfg
    return cfg
