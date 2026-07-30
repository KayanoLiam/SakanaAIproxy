"""
Cloudflare temporary email operations.
Uses dreamhunter3333/cloudflare_temp_email admin API.
"""
import re
import secrets
import string
import time
from typing import Any, Optional
from urllib.parse import urljoin, urlparse

# Prefer standard requests; fall back to curl_cffi if TLS fingerprinting needed
_use_curl_cffi = False
try:
    from curl_cffi import requests as http_requests
    _use_curl_cffi = True
except ImportError:
    import requests as http_requests


def _request(method: str, url: str, **kwargs) -> http_requests.Response:
    """Make HTTP request with retry and TLS compatibility."""
    kwargs.setdefault("timeout", 20)
    last_err = None
    for attempt in range(3):
        try:
            if _use_curl_cffi:
                # curl_cffi: ensure impersonate is set for TLS compatibility
                kwargs.setdefault("impersonate", "chrome110")
            return http_requests.request(method, url, **kwargs)
        except Exception as e:
            last_err = e
            if attempt < 2:
                time.sleep(1 * (attempt + 1))
    raise last_err


def load_config():
    from config_loader import load_config as _load
    return _load()


def _cfg():
    return load_config()


def generate_username(length: int = 10) -> str:
    chars = string.ascii_lowercase + string.digits
    return "".join(secrets.choice(chars) for _ in range(length))


def _build_headers(content_type: bool = False) -> dict:
    c = _cfg()
    headers = {"Content-Type": "application/json"} if content_type else {}
    key = (c.get("cloudflare_api_key") or "").strip()
    mode = (c.get("cloudflare_auth_mode") or "none").strip().lower()
    if not key:
        return headers
    if mode == "x-admin-auth":
        headers["x-admin-auth"] = key
    elif mode == "x-api-key":
        headers["X-API-Key"] = key
    elif mode == "bearer":
        headers["Authorization"] = f"Bearer {key}"
    return headers


def create_address() -> tuple[str, str]:
    """
    Create a Cloudflare temp email address via admin API.
    Returns (address, jwt).
    """
    c = _cfg()
    base = c["cloudflare_api_base"].rstrip("/")
    path = c.get("cloudflare_path_accounts", "/admin/new_address")
    domain = c.get("defaultDomains", "").strip()
    name = generate_username()

    payload: dict[str, Any] = {
        "name": name,
        "enablePrefix": True,
    }
    if domain:
        payload["domain"] = domain

    headers = _build_headers(content_type=True)
    resp = _request("POST",
        f"{base}{path}",
        json=payload,
        headers=headers,
    )
    resp.raise_for_status()
    data = resp.json()
    address = str(data.get("address", "")).strip()
    jwt = str(data.get("jwt", "")).strip()
    if not address or not jwt:
        raise RuntimeError("Missing address/jwt in temp-email API response")
    return address, jwt


def fetch_messages(jwt: str) -> list[dict]:
    """
    Fetch recent messages for a temp email address.
    """
    c = _cfg()
    base = c["cloudflare_api_base"].rstrip("/")
    path = c.get("cloudflare_path_messages", "/api/mails")

    resp = _request("GET",
        f"{base}{path}",
        params={"limit": 20, "offset": 0},
        headers={"Authorization": f"Bearer {jwt}"},
    )
    if resp.status_code >= 400:
        return []
    data = resp.json() if resp.text else {}
    if isinstance(data, dict):
        if isinstance(data.get("results"), list):
            return data["results"]
        if isinstance(data.get("data"), list):
            return data["data"]
        if isinstance(data.get("messages"), list):
            return data["messages"]
    if isinstance(data, list):
        return data
    return []


def get_message_detail(jwt: str, mail_id: str) -> dict:
    """
    Get full message detail including HTML/text body.
    """
    c = _cfg()
    base = c["cloudflare_api_base"].rstrip("/")

    for url in [
        f"{base}/api/mail/{mail_id}",
        f"{base}/api/mails/{mail_id}",
    ]:
        try:
            resp = _request("GET",
                url,
                headers={"Authorization": f"Bearer {jwt}"},
            )
            if resp.status_code >= 400:
                continue
            data = resp.json()
            if isinstance(data, dict):
                return data
        except Exception:
            continue
    return {}


def _decode_mime_raw(raw_content: str) -> str:
    """
    Decode a MIME multipart/alternative raw email into plain text.
    Handles base64 and quoted-printable Content-Transfer-Encoding.
    """
    import base64
    import quopri

    # Find the multipart boundary
    boundary_match = re.search(r'boundary="([^"]+)"', raw_content)
    if not boundary_match:
        # Not multipart — try to decode the whole thing
        return raw_content

    boundary = boundary_match.group(1)
    # Split by boundary (preceded by --)
    parts = re.split(rf'--{re.escape(boundary)}(?:--)?', raw_content)

    decoded_texts = []
    for part in parts:
        if not part.strip():
            continue

        # Extract encoding
        enc_match = re.search(r'Content-Transfer-Encoding:\s*(\S+)', part, re.IGNORECASE)
        encoding = (enc_match.group(1) or '').lower() if enc_match else ''

        # Split headers from body
        body_split = re.split(r'\n\s*\n', part, maxsplit=1)
        if len(body_split) < 2:
            continue
        body = body_split[1].strip()

        try:
            if encoding == 'base64':
                # Clean base64 content (remove non-base64 chars)
                cleaned = re.sub(r'[^A-Za-z0-9+/=]', '', body)
                decoded = base64.b64decode(cleaned).decode('utf-8', errors='ignore')
                decoded_texts.append(decoded)
            elif encoding == 'quoted-printable':
                decoded = quopri.decodestring(body.encode('ascii', errors='ignore')).decode('utf-8', errors='ignore')
                decoded_texts.append(decoded)
            else:
                decoded_texts.append(body)
        except Exception:
            decoded_texts.append(body)

    return '\n'.join(decoded_texts)


def extract_activation_link(item: dict, detail: dict) -> Optional[str]:
    """
    Extract the account activation link from an email.
    Handles MIME multipart/base64 encoded emails.
    """
    # Collect all text content, including decoded MIME
    parts: list[str] = []

    # First, try to decode the raw email
    raw = detail.get("raw", "")
    if raw:
        decoded = _decode_mime_raw(raw)
        parts.append(decoded)

    # Also add any plain text/HTML fields
    for src in (item, detail):
        for k in ("text", "html", "content", "intro", "body", "snippet"):
            v = src.get(k)
            if isinstance(v, str) and v.strip():
                parts.append(v)
        html_val = src.get("html")
        if isinstance(html_val, str):
            html_val = [html_val]
        if isinstance(html_val, list):
            for h in html_val:
                if isinstance(h, str):
                    parts.append(h)

    all_text = "\n".join(parts)
    if not all_text:
        return None

    # Find URLs
    url_pattern = re.compile(r'https?://[^\s<>"\')\]}>]+')
    urls = url_pattern.findall(all_text)

    # Decode HTML entities in URLs
    def unescape_url(u: str) -> str:
        return u.replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", '"')

    # Priority: activation/verify/signup links
    for url in urls:
        url_lower = url.lower()
        # Common patterns for activation
        if any(kw in url_lower for kw in ["token=", "verify", "activate", "confirm", "signup", "login/callback", "oobcode=", "mode=signin", "__/auth/action"]):
            return unescape_url(url.rstrip(".,;:'\")\\>}"))

    # Fallback: return the first URL that goes to sakana domain
    sakana_keywords = ["sakana", "chat", "login", "auth", "firebaseapp"]
    for url in urls:
        url_lower = url.lower()
        if any(kw in url_lower for kw in sakana_keywords):
            return unescape_url(url.rstrip(".,;:'\")\\>}"))

    # Last resort: first URL found
    return unescape_url(urls[0].rstrip(".,;:'\")\\>}")) if urls else None


def poll_for_activation_link(
    jwt: str,
    timeout: int = 180,
    interval: int = 3,
    log=None,
) -> Optional[str]:
    """
    Poll the inbox until an activation link is found or timeout.

    Args:
        jwt: Email JWT for API access
        timeout: Max seconds to wait
        interval: Seconds between polls
        log: Optional logging function

    Returns:
        Activation URL string, or None if timeout
    """
    deadline = time.time() + timeout
    seen_ids: set[str] = set()

    def _log(msg):
        if log:
            log(msg)

    _log(f"[mail] Polling for activation email (timeout={timeout}s)...")

    while time.time() < deadline:
        try:
            messages = fetch_messages(jwt)
            _log(f"[mail] {len(messages)} messages in inbox")

            for msg in messages:
                mail_id = str(msg.get("id") or msg.get("mail_id") or "")
                if not mail_id or mail_id in seen_ids:
                    continue
                seen_ids.add(mail_id)

                subject = msg.get("subject", "")
                _log(f"[mail] New message: id={mail_id} subject=\"{subject[:60]}\" from={msg.get('from', '?')}")

                detail = get_message_detail(jwt, mail_id)
                link = extract_activation_link(msg, detail)
                if link:
                    from config_loader import redact_secret
                    _log(f"[mail] Found activation link: {redact_secret(link, keep_start=24, keep_end=8)}")
                    return link
                else:
                    _log(f"[mail] No link found in this message")

        except Exception as e:
            from config_loader import sanitize_error
            _log(f"[mail] Poll error: {sanitize_error(e)}")

        time.sleep(interval)

    _log(f"[mail] Timeout: no activation link found after {timeout}s")
    return None
