#!/usr/bin/env python3
"""
Sakana AI Auto Register — CLI entry point.

Usage:
    python main.py              # Register one account (or as configured)
    python main.py --count 5    # Register 5 accounts
"""
import argparse
import datetime
import json
import os
import signal
import time

import browser
from config_loader import load_config, redact_email, redact_secret, sanitize_error
from register import register_one_account

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
DEFAULT_OUTPUT = os.path.join(SCRIPT_DIR, "cookies.txt")

_stop_requested = False


def log(msg: str):
    ts = datetime.datetime.now().strftime("%H:%M:%S")
    print(f"[{ts}] {msg}", flush=True)


def save_cookie(cookie: str, output_file: str, email: str = ""):
    """Append cookie UUID to output file and optionally push to proxy."""
    line = f"{cookie}\n"
    with open(output_file, "a", encoding="utf-8") as f:
        f.write(line)
    log(f"Saved cookie {redact_secret(cookie)} to {output_file}")

    config = load_config()
    proxy_url = (config.get("sakanaproxy_url") or "").strip()
    proxy_token = (config.get("sakanaproxy_token") or "").strip()
    if proxy_url and proxy_token:
        try:
            import urllib.request
            import urllib.error
            import json

            endpoint = f"{proxy_url.rstrip('/')}/admin/api/accounts"
            payload = {
                "cookie": cookie,
                "label": "Auto-reg",
                "email": email,
            }
            req = urllib.request.Request(
                endpoint,
                data=json.dumps(payload).encode("utf-8"),
                headers={
                    "Content-Type": "application/json",
                    "X-Admin-Token": proxy_token,
                },
                method="POST",
            )
            resp = urllib.request.urlopen(req, timeout=10)
            result = json.loads(resp.read().decode())
            validation = result.get("validation") or {}
            account = result.get("account") or {}
            account_id = account.get("id") or "?"
            username = validation.get("username") or "ok"
            user_display = redact_email(username) if "@" in str(username) else username

            if validation.get("valid"):
                # Do not log proxy URL / full cookie / full email
                log(
                    f"[+] Pushed to SakanaProxy account={account_id} "
                    f"cookie={redact_secret(cookie)} user={user_display}"
                )
            else:
                log(
                    f"[-] Pushed to SakanaProxy but cookie invalid "
                    f"account={account_id} cookie={redact_secret(cookie)} "
                    f"valid={validation.get('valid')}"
                )
        except Exception as e:
            # urllib errors often embed the full URL — sanitize before logging
            log(f"[-] Failed to push to SakanaProxy: {type(e).__name__}: {sanitize_error(e)}")


def handle_sigint(signum, frame):
    global _stop_requested
    if _stop_requested:
        log("Force exit!")
        try:
            browser.stop()
        except Exception:
            pass
        os._exit(1)
    _stop_requested = True
    log("Stopping... (Ctrl+C again to force exit)")


def main():
    parser = argparse.ArgumentParser(description="Sakana AI Auto Register")
    parser.add_argument("--count", "-c", type=int, default=None, help="Number of accounts to register")
    parser.add_argument("--output", "-o", type=str, default=DEFAULT_OUTPUT, help="Output file path")
    args = parser.parse_args()

    config = load_config()
    count = args.count or config.get("register_count", 1)
    output_file = args.output

    signal.signal(signal.SIGINT, handle_sigint)

    log("Sakana AI Auto Register")
    log(f"Output: {output_file}")
    log(f"Target: {count} account(s)")
    log(f"CF API:  {'configured' if config.get('cloudflare_api_base') else '(not set)'}")
    log(
        f"Proxy:   {'configured' if (config.get('sakanaproxy_url') and config.get('sakanaproxy_token')) else '(not set)'}"
    )
    log("")

    success = 0
    fail = 0

    for i in range(count):
        if _stop_requested:
            log("Stopped by user.")
            break

        log(f"--- Account {i + 1}/{count} ---")
        try:
            result = register_one_account(log=log)
            # Handle both returning a string (cookie) or tuple (cookie, email)
            if isinstance(result, tuple):
                cookie, email = result
            else:
                cookie = result
                email = ""
                
            if cookie:
                save_cookie(cookie, output_file, email)
                success += 1
                log(f"[+] SUCCESS ({success} total)")
            else:
                fail += 1
                log("[-] FAILED — no cookie obtained")
        except Exception as e:
            fail += 1
            log(f"[-] FAILED: {sanitize_error(e)}")

        # Brief pause between accounts
        if i < count - 1 and not _stop_requested:
            time.sleep(2)

    log("")
    log(f"=== Done: {success} success, {fail} failed ===")

    # Cleanup
    try:
        browser.stop()
    except Exception:
        pass


if __name__ == "__main__":
    main()
