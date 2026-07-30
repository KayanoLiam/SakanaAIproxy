"""
Sakana AI registration flow.
Orchestrates browser + temp email to register one account.

Sakana Chat (chat.sakana.ai) is a React/Next.js app (HuggingFace chat-ui fork).
The UI is in Japanese by default. The login flow:
  1. Click ログイン (Login) → modal opens
  2. Click "Continue with email" → email input → submit
  3. Activation email sent → click link → set password → logged in
"""
import secrets
import string
import time

import browser
import mail
from config_loader import redact_email, redact_secret, redact_url, sanitize_error


SAKANA_BASE = "https://chat.sakana.ai"


def generate_password(length: int = 16) -> str:
    """Generate a random password."""
    chars = string.ascii_letters + string.digits + "!@#$%^&*"
    return "".join(secrets.choice(chars) for _ in range(length))


def _dump_state(stage: str, log=None):
    """Dump ALL visible elements for debugging."""
    if not log:
        return
    page = browser.get_page()
    if page is None:
        return
    info = browser.page_info()
    log(f"  [{stage}] URL: {redact_url(info.get('url', '?'))}")
    log(f"  [{stage}] Title: {info.get('title', '?')}")

    # Use DrissionPage native to dump all buttons/links with text
    try:
        for tag_name, label in [('tag:button', 'Buttons'), ('tag:a', 'Links'), ('tag:input', 'Inputs')]:
            items = []
            for el in page.eles(tag_name):
                try:
                    t = (el.text or '').strip()
                    if tag_name == 'tag:input':
                        t = f"type={el.attr('type')} name={el.attr('name')} placeholder={el.attr('placeholder')}"
                    if t:
                        items.append(t[:60])
                except Exception:
                    pass
            if items:
                log(f"  [{stage}] {label}: {items}")
    except Exception:
        pass


def _wait_and_click(text: str, timeout: float = 15, log=None) -> bool:
    """Wait for an element containing text to appear and click it."""
    ok = browser.click(text_contains=text, timeout=timeout, log=log)
    if ok:
        time.sleep(1)
    return ok


def _extract_cookie(log=None) -> str | None:
    """Extract sakana-chat cookie."""
    # Try primary cookie name
    for name in ["sakana-chat", "session", "token"]:
        c = browser.get_cookie(name)
        if c:
            return c

    # Scan all cookies
    for c in browser.get_all_cookies():
        name = (c.get("name") or "").lower()
        if "sakana" in name or "chat" in name:
            return c.get("value", "")

    return None


def register_one_account(log=None) -> str | None:
    """
    Register one Sakana AI account.
    Returns sakana-chat cookie UUID or None.
    """
    def _log(msg):
        if log:
            log(msg)
        else:
            print(msg)

    # ---- Step 1: Create temp email ----
    _log("[1/6] Creating temp email...")
    try:
        email_addr, email_jwt = mail.create_address()
        _log(f"       Email: {redact_email(email_addr)}")
    except Exception as e:
        _log(f"[-] Failed to create temp email: {sanitize_error(e)}")
        return None

    # ---- Step 2: Start browser & navigate ----
    _log("[2/6] Starting browser + navigating to Sakana Chat...")
    try:
        browser.start(log=log)
        browser.navigate(SAKANA_BASE, log=log, wait=5)
    except Exception as e:
        _log(f"[-] Failed to start browser: {sanitize_error(e)}")
        return None

    try:
        _dump_state("home", log)

        # Wait for React to fully render — poll for login button
        _log("[3/6] Waiting for page to fully load...")
        page = browser.get_page()
        login_btn = None
        for _ in range(30):  # Up to 15 seconds
            for btn in page.eles('tag:button'):
                if 'ログイン' in (btn.text or ''):
                    login_btn = btn
                    break
            if login_btn:
                break
            time.sleep(0.5)

        if not login_btn:
            # Dump all available buttons for debug
            all_texts = []
            for btn in page.eles('tag:button'):
                t = (btn.text or '').strip()
                if t:
                    all_texts.append(t)
            _log(f"[-] Login button not found. Available buttons: {all_texts}")
            raise Exception("Login button not found on page (waited 15s)")

        _log("[3/6] Clicking login button...")
        try:
            login_btn.click()
            _log("       Login clicked!")
        except Exception as e:
            _log(f"[-] Login click failed: {sanitize_error(e)}")
            raise
        _dump_state("post-login", log)

        # ---- Step 4: Fill email in the login modal ----
        # The modal already has an email input (placeholder="メールアドレス")
        # and a 続ける (Continue) button
        _log("[4/6] Filling email in login modal...")

        if not browser.fill_input("email", email_addr, timeout=10, log=log):
            # Fallback: try by placeholder
            if not browser.fill_input("メールアドレス", email_addr, by="auto", timeout=5, log=log):
                raise Exception("Could not find email input field in modal")

        time.sleep(0.5)

        # ---- Step 5: Click Continue ----
        _log("       Clicking Continue...")
        submitted = False
        for text in ["続ける", "Continue", "次へ"]:
            if _wait_and_click(text, timeout=3, log=log):
                _log(f"       Submitted: '{text}'")
                submitted = True
                break
        if not submitted:
            raise Exception("Could not submit email")
        _dump_state("post-email-submit", log)

        # ---- Step 7: Wait for activation email ----
        _log("[5/6] Waiting for activation email...")
        activation_link = mail.poll_for_activation_link(
            email_jwt, timeout=180, interval=3, log=log,
        )

        if not activation_link:
            raise Exception("Did not receive activation email")

        _log(f"       Link: {redact_secret(activation_link, keep_start=24, keep_end=8)}")

        # ---- Step 8: Navigate to Firebase activation link ----
        _log("[6/6] Activating account via Firebase link...")
        browser.navigate(activation_link, log=log, wait=5)

        # Firebase processes the oobCode client-side then redirects to continueUrl
        # Wait for the redirect to happen
        _log("       Waiting for Firebase redirect...")
        page = browser.get_page()
        for _ in range(30):
            time.sleep(0.5)
            try:
                current_url = page.url
                if 'chat.sakana.ai' in current_url and 'firebaseapp.com' not in current_url:
                    _log(f"       Redirected to: {redact_url(current_url)}")
                    break
            except Exception:
                pass

        # Go to Sakana Chat to trigger cookie setting
        _log("       Navigating to Sakana Chat...")
        browser.navigate(SAKANA_BASE, log=log, wait=4)
        _dump_state("final", log)

        # ---- Step 9: User is logged in, extract cookie via CDP ----
        _log("       Extracting sakana-chat cookie via CDP...")
        cookie = _extract_cookie(log=log)
        if cookie:
            # Also check expiry
            import datetime
            page = browser.get_page()
            cdp = page.run_cdp("Network.getAllCookies")
            for c in cdp.get("cookies", []):
                if c.get("name") == "sakana-chat":
                    exp = c.get("expires", 0)
                    if exp and not c.get("session"):
                        exp_dt = datetime.datetime.fromtimestamp(exp)
                        remaining = exp_dt - datetime.datetime.now()
                        _log(f"       Cookie expires: {exp_dt} ({remaining.days}d {remaining.seconds//3600}h remaining)")
                    else:
                        _log(f"       Cookie: session cookie (no fixed expiry)")
                    break
            _log(f"[+] SUCCESS — sakana-chat cookie: {redact_secret(cookie)}")
            return cookie, email_addr

        all_cookies = browser.get_all_cookies()
        _log(f"[-] No sakana-chat cookie found. All cookies: {[(c.get('name'), c.get('domain','')) for c in all_cookies]}")
        return None, email_addr

    except Exception as e:
        _log(f"[-] Registration error: {sanitize_error(e)}")
        return None

    finally:
        browser.restart(log=log)
