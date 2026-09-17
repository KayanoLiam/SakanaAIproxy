#!/usr/bin/env python3
"""Register a Sakana account via Cloudflare Email Routing (twitter.monster)
and print the sakana-chat cookie. Inbox is polled from grok-temp-email D1.
"""
from __future__ import annotations

import gzip
import json
import os
import re
import secrets
import subprocess
import sys
import time

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, SCRIPT_DIR)

import browser
import mail
from config_loader import redact_email, redact_secret, redact_url, sanitize_error

SAKANA_BASE = "https://chat.sakana.ai"
DB_NAME = "grok-temp-email-db"
DOMAIN = "twitter.monster"


def log(msg: str) -> None:
    ts = time.strftime("%H:%M:%S")
    print(f"[{ts}] {msg}", flush=True)


def d1(sql: str) -> list[dict]:
    cmd = [
        "npx", "--yes", "wrangler", "d1", "execute", DB_NAME,
        "--remote", "--command", sql, "--json",
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
    if proc.returncode != 0:
        raise RuntimeError(f"d1 failed: {proc.stderr[-400:] or proc.stdout[-400:]}")
    # wrangler prints warnings before JSON
    raw = proc.stdout
    start = raw.find("[")
    if start < 0:
        raise RuntimeError(f"d1 no json: {raw[-300:]}")
    data = json.loads(raw[start:])
    return data[0].get("results") or []


def create_mailbox() -> str:
    local = "sakf" + secrets.token_hex(3)
    email = f"{local}@{DOMAIN}"
    esc = email.replace("'", "''")
    d1(
        "INSERT INTO address (name, source_meta) "
        f"VALUES ('{esc}', 'sakanaproxy-live-test')"
    )
    return email


def _decode_mail_body(row: dict) -> str:
    parts: list[str] = []
    raw = row.get("raw")
    if isinstance(raw, str) and raw.strip():
        parts.append(raw)
        try:
            parts.append(mail._decode_mime_raw(raw))
        except Exception:
            pass
    blob = row.get("raw_blob")
    if blob:
        data = None
        if isinstance(blob, str):
            try:
                data = bytes.fromhex(blob) if re.fullmatch(r"[0-9a-fA-F]+", blob) else blob.encode("latin1", "replace")
            except Exception:
                data = None
        elif isinstance(blob, (bytes, bytearray)):
            data = bytes(blob)
        if data:
            if data[:2] == b"\x1f\x8b":
                try:
                    data = gzip.decompress(data)
                except Exception:
                    pass
            text = data.decode("utf-8", "replace")
            parts.append(text)
            try:
                parts.append(mail._decode_mime_raw(text))
            except Exception:
                pass
    return "\n".join(parts)


def poll_activation(email: str, timeout: int = 180, interval: int = 5) -> str | None:
    esc = email.replace("'", "''")
    deadline = time.time() + timeout
    seen: set[int] = set()
    log(f"[mail] polling D1 inbox for {redact_email(email)}")
    while time.time() < deadline:
        rows = d1(
            "SELECT id, source, address, raw, "
            "length(raw) AS rlen, length(raw_blob) AS blen, created_at "
            f"FROM raw_mails WHERE address = '{esc}' ORDER BY id DESC LIMIT 10"
        )
        log(f"[mail] {len(rows)} message(s)")
        for row in rows:
            mid = int(row.get("id") or 0)
            if mid in seen:
                continue
            seen.add(mid)
            log(f"[mail] new id={mid} from={row.get('source')} rlen={row.get('rlen')} blen={row.get('blen')}")
            # fetch full raw/blob separately if truncated
            full = d1(
                f"SELECT id, source, raw, hex(raw_blob) AS raw_blob FROM raw_mails WHERE id = {mid}"
            )
            body = _decode_mail_body(full[0] if full else row)
            link = mail.extract_activation_link({"source": row.get("source")}, {"raw": body, "text": body})
            if link:
                log(f"[mail] activation link {redact_secret(link, keep_start=24, keep_end=8)}")
                return link
            log("[mail] no activation link in this message")
        time.sleep(interval)
    return None


def enable_headless() -> None:
    # Headless is skipped: Cloudflare Turnstile on the sign-in dialog
    # does not mint a token without a real window.
    return


def register(email: str) -> str | None:
    enable_headless()
    log("[1/5] starting browser")
    browser.start(log=log)
    try:
        if not browser.navigate(SAKANA_BASE, log=log, wait=4):
            raise RuntimeError("failed to open Sakana Chat")

        info = browser.page_info()
        log(f"       title={info.get('title')} buttons={info.get('buttons')}")

        log("[2/5] clicking login")
        clicked = False
        for text in ("Sign in", "ログイン", "Login", "サインイン"):
            if browser.click(text_contains=text, timeout=8, log=log):
                clicked = True
                break
        if not clicked:
            raise RuntimeError(f"login button not found: {info.get('buttons')}")
        time.sleep(1.5)

        log("[3/5] filling email")
        filled = browser.js(
            """
            const val = arguments[0];
            const input = document.querySelector('input[type="email"]')
              || document.querySelector('input[placeholder*="sakana"]')
              || document.querySelector('input[placeholder*="example@"]');
            if (!input) return {state: 'not-found'};
            input.focus();
            const proto = Object.getPrototypeOf(input);
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (setter) setter.call(input, val); else input.value = val;
            input.dispatchEvent(new InputEvent('input', {bubbles: true, data: val}));
            input.dispatchEvent(new Event('change', {bubbles: true}));
            return {state: 'filled', value: input.value, turnstile: !!document.querySelector('[name="cf-turnstile-response"]')};
            """,
            email,
        )
        log(f"       fill={filled}")
        if not filled or filled.get("state") != "filled":
            raise RuntimeError(f"email input not found after sign-in: {browser.page_info()}")

        log("       waiting for Turnstile token")
        token_ok = False
        for i in range(40):
            token = browser.js(
                "const el=document.querySelector('[name=\"cf-turnstile-response\"]');"
                "return el ? (el.value||'').length : -1;"
            )
            log(f"       turnstile_len={token}")
            if isinstance(token, int) and token > 10:
                token_ok = True
                break
            if isinstance(token, str) and len(token) > 10:
                token_ok = True
                break
            time.sleep(1)
        if not token_ok:
            log("       Turnstile did not produce a token; continuing anyway")

        submitted = False
        for text in ("Continue", "続ける", "次へ", "送信", "Send"):
            if browser.click(text_contains=text, timeout=4, log=log):
                submitted = True
                break
        if not submitted:
            raise RuntimeError("could not submit email")
        time.sleep(2)
        post = browser.page_info()
        log(f"       post-submit url={post.get('url')} buttons={post.get('buttons')}")
        # Wait a bit for Turnstile / send-link confirmation
        for _ in range(8):
            body = browser.js("return (document.body.innerText || '').slice(0, 800)") or ""
            if any(k in body for k in ("sent", "送信", "check your", "inbox", "メール")):
                log("       confirmation text detected")
                break
            time.sleep(1)
        log(f"       body_snip={(browser.js('return (document.body.innerText||\"\").slice(0,400)') or '')!r}")

        log("[4/5] waiting for activation email")
        link = poll_activation(email)
        if not link:
            raise RuntimeError("activation email timeout")

        log("[5/5] opening activation link")
        browser.navigate(link, log=log, wait=4)
        page = browser.get_page()
        for _ in range(40):
            time.sleep(0.4)
            try:
                url = page.url
                if "chat.sakana.ai" in url and "firebaseapp.com" not in url:
                    log(f"       redirected {redact_url(url)}")
                    break
            except Exception:
                pass
        browser.navigate(SAKANA_BASE, log=log, wait=3)

        cookie = None
        for name in ("sakana-chat", "session", "token"):
            cookie = browser.get_cookie(name)
            if cookie:
                break
        if cookie:
            log(f"[+] cookie {redact_secret(cookie)}")
            return cookie
        names = [(c.get("name"), c.get("domain")) for c in browser.get_all_cookies()]
        log(f"[-] no sakana-chat cookie; names={names}")
        return None
    finally:
        try:
            browser.stop()
        except Exception:
            pass


def main() -> int:
    preset = os.environ.get("SAKANA_LIVE_EMAIL", "").strip()
    email_file = "/tmp/sakana-live-email.txt"
    if preset:
        email = preset
    elif os.path.isfile(email_file):
        email = Path_read(email_file)
        log(f"using existing mailbox {redact_email(email)}")
    else:
        email = create_mailbox()
        log(f"created mailbox {redact_email(email)}")
    cookie = register(email)
    if not cookie:
        return 1
    out = os.path.join(SCRIPT_DIR, "cookies.txt")
    with open(out, "a", encoding="utf-8") as f:
        f.write(cookie + "\n")
    cookie_path = "/tmp/sakana-live-cookie.txt"
    with open(cookie_path, "w", encoding="utf-8") as f:
        f.write(cookie)
    os.chmod(cookie_path, 0o600)
    log(f"wrote cookie to {out} and {cookie_path}")
    return 0


def Path_read(path: str) -> str:
    with open(path, encoding="utf-8") as f:
        return f.read().strip()


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as e:
        log(f"FAILED: {sanitize_error(e)}")
        raise
