"""
Browser automation layer using DrissionPage (Chromium CDP).
"""
import os
import time
from DrissionPage import Chromium, ChromiumOptions


_USER_DATA_BASE = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".browser_profiles")

# Thread-local storage for browser/page instance
_browser = None
_page = None
_profile_dir = None


def _load_config():
    from config_loader import load_config
    return load_config()


def _create_options() -> ChromiumOptions:
    c = _load_config()
    co = ChromiumOptions()

    # Use unique profile directory for isolation
    global _profile_dir
    import secrets
    _profile_dir = os.path.join(_USER_DATA_BASE, secrets.token_hex(8))
    co.set_user_data_path(_profile_dir)

    # Proxy
    proxy = (c.get("proxy") or "").strip()
    if proxy:
        co.set_proxy(proxy)

    # Headless? No — we need to interact with the page
    co.headless(False)

    # Common anti-detection args
    co.set_argument("--no-sandbox")
    co.set_argument("--disable-gpu")
    co.set_argument("--disable-dev-shm-usage")
    co.set_argument("--disable-blink-features=AutomationControlled")
    co.set_argument("--disable-features=Translate")

    # Custom UA from config
    ua = (c.get("user_agent") or "").strip()
    if ua:
        co.set_argument(f"--user-agent={ua}")

    return co


def start(log=None):
    """Start browser and return (browser, page)."""
    global _browser, _page
    stop()  # Ensure clean state

    def _log(msg):
        if log:
            log(msg)

    for attempt in range(1, 5):
        try:
            _browser = Chromium(_create_options())
            tabs = _browser.get_tabs()
            _page = tabs[-1] if tabs else _browser.new_tab()
            if attempt > 1:
                _log(f"[browser] Started on attempt {attempt}")
            return _browser, _page
        except Exception as e:
            from config_loader import sanitize_error
            _log(f"[browser] Start failed (attempt {attempt}/4): {sanitize_error(e)}")
            try:
                if _browser:
                    _browser.quit(del_data=True)
            except Exception:
                pass
            _browser = None
            _page = None
            time.sleep(min(1.5 * attempt, 4))

    raise Exception("Browser start failed after 4 attempts")


def stop():
    """Stop browser and clean up profile."""
    global _browser, _page, _profile_dir
    if _browser:
        try:
            _browser.quit(del_data=True)
        except Exception:
            pass
    _browser = None
    _page = None

    # Clean up profile dir
    if _profile_dir:
        import shutil
        root = os.path.abspath(_USER_DATA_BASE)
        abs_profile = os.path.abspath(_profile_dir)
        if abs_profile.startswith(root) and os.path.isdir(abs_profile):
            try:
                shutil.rmtree(abs_profile, ignore_errors=True)
            except Exception:
                pass
        _profile_dir = None


def restart(log=None):
    """Stop and restart browser."""
    stop()
    return start(log=log)


def get_page():
    """Get current page, starting browser if needed."""
    global _page
    if _page is None:
        start()
    return _page


def get_browser():
    """Get current browser instance."""
    global _browser
    return _browser


def get_cookie(name: str) -> str | None:
    """
    Extract a specific cookie value from the browser via CDP.
    """
    page = get_page()
    if page is None:
        return None

    try:
        result = page.run_cdp("Network.getAllCookies")
        for c in result.get("cookies", []):
            if c.get("name") == name:
                return c.get("value", "")
    except Exception:
        pass

    return None


def get_all_cookies() -> list[dict]:
    """Get all browser cookies via CDP."""
    page = get_page()
    if page is None:
        return []
    try:
        result = page.run_cdp("Network.getAllCookies")
        return result.get("cookies", [])
    except Exception:
        return []


def navigate(url: str, log=None, wait: float = 2.0) -> bool:
    """
    Navigate to a URL and wait for page load.
    Returns True on success.
    """
    page = get_page()
    if page is None:
        return False

    def _log(msg):
        if log:
            log(msg)

    try:
        page.get(url)
        page.wait.doc_loaded()
        time.sleep(wait)  # Extra time for JS rendering
        from config_loader import redact_url
        _log(f"[browser] Navigated to: {redact_url(page.url)}")
        return True
    except Exception as e:
        from config_loader import sanitize_error
        _log(f"[browser] Navigation failed: {sanitize_error(e)}")
        return False


def js(script: str, *args):
    """Execute JavaScript in the page context."""
    page = get_page()
    if page is None:
        return None
    try:
        return page.run_js(script, *args)
    except Exception as e:
        return None


def _find_and_click_by_text(page, text_contains: str) -> bool:
    """Try to find and click an element by text using multiple strategies."""
    # Strategy 1: Iterate DrissionPage native buttons
    for tag in ['tag:button', 'tag:a', 'tag:span']:
        try:
            for el in page.eles(tag):
                if text_contains in (el.text or ''):
                    el.click()
                    return True
        except Exception:
            continue

    # Strategy 2: DrissionPage native text search
    for pattern in [
        f'tag:button@@text():{text_contains}',
        f'tag:a@@text():{text_contains}',
        f'@@text():{text_contains}',
    ]:
        try:
            el = page.ele(pattern, timeout=0.3)
            if el:
                el.click()
                return True
        except Exception:
            continue

    # Strategy 3: JS click
    try:
        result = page.run_js("""
            const search = arguments[0].toLowerCase();
            for (const tag of ['button', 'a', 'span', 'div', 'li']) {
                for (const el of document.getElementsByTagName(tag)) {
                    const txt = (el.innerText || el.textContent || '').toLowerCase();
                    if (txt.includes(search) && el.getBoundingClientRect().width > 0) {
                        el.click();
                        return {clicked: true, tag};
                    }
                }
            }
            return {clicked: false};
        """, text_contains)
        if result and result.get("clicked"):
            return True
    except Exception:
        pass

    return False


def click(text_contains: str = "", selector: str = "", timeout: float = 15, log=None) -> bool:
    """
    Click an element by text content or CSS selector.
    Polls until the element appears (for late-rendering React pages).
    """
    page = get_page()
    if page is None:
        return False

    def _log(msg):
        if log:
            log(msg)

    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            if selector:
                el = page.ele(selector, timeout=0.3)
                if el:
                    try:
                        el.click()
                        return True
                    except Exception:
                        pass

            if text_contains:
                if _find_and_click_by_text(page, text_contains):
                    _log(f"[browser] Clicked: '{text_contains}'")
                    return True

        except Exception as e:
            _log(f"[browser] Click error: {e}")

        time.sleep(0.5)

    _log(f"[browser] Click timeout: text='{text_contains}' selector='{selector}'")
    return False


def fill_input(selector_or_type: str, value: str, by: str = "auto", timeout: float = 15, log=None) -> bool:
    """
    Fill an input field.

    Args:
        selector_or_type: CSS selector, or input type (e.g., 'email', 'password', 'text')
        value: Value to fill
        by: 'selector', 'type', 'name', 'auto' (tries multiple strategies)
        timeout: Max wait seconds
    """
    page = get_page()
    if page is None:
        return False

    def _log(msg):
        if log:
            log(msg)

    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            result = page.run_js("""
                const sel = arguments[0];
                const val = arguments[1];
                const mode = arguments[2];

                let input = null;

                if (mode === 'selector') {
                    input = document.querySelector(sel);
                } else if (mode === 'type') {
                    input = document.querySelector(`input[type="${sel}"]`);
                } else if (mode === 'name') {
                    input = document.querySelector(`input[name="${sel}"]`);
                } else {
                    // auto: try selector first, then type, then name, then attribute search
                    input = document.querySelector(sel);
                    if (!input) input = document.querySelector(`input[type="${sel}"]`);
                    if (!input) input = document.querySelector(`input[name="${sel}"]`);
                    if (!input) input = document.querySelector(`input[autocomplete="${sel}"]`);
                    if (!input) input = document.querySelector(`input[data-testid="${sel}"]`);
                    if (!input) {
                        // fuzzy search by placeholder/aria-label
                        const all = [...document.querySelectorAll('input:not([type="hidden"])')];
                        input = all.find(el => {
                            const meta = [
                                el.placeholder, el.getAttribute('aria-label'),
                                el.name, el.getAttribute('autocomplete'),
                                el.id
                            ].filter(Boolean).join(' ').toLowerCase();
                            return meta.includes(sel.toLowerCase());
                        }) || null;
                    }
                }

                if (!input || input.offsetParent === null) {
                    return {state: 'not-found', mode};
                }

                // Clear and fill
                input.focus();
                input.click();

                // Use native setter for React-controlled inputs
                const proto = Object.getPrototypeOf(input);
                const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
                if (setter) {
                    setter.call(input, '');
                    setter.call(input, val);
                } else {
                    input.value = '';
                    input.value = val;
                }

                input.dispatchEvent(new InputEvent('input', {bubbles: true, data: val}));
                input.dispatchEvent(new Event('change', {bubbles: true}));
                input.blur();

                return {state: 'filled', value: input.value, type: input.type, name: input.name};
            """, selector_or_type, value, by)

            if result and result.get("state") == "filled":
                _log(f"[browser] Filled input: type={result.get('type')} name={result.get('name')}")
                return True

            if result and result.get("state") == "not-found":
                _log(f"[browser] Input not found yet: {selector_or_type} (mode={by})")

        except Exception as e:
            _log(f"[browser] Fill error: {e}")

        time.sleep(0.5)

    _log(f"[browser] Fill timeout: {selector_or_type}")
    return False


def page_info() -> dict:
    """Get current page diagnostic info."""
    page = get_page()
    if page is None:
        return {"url": "", "title": "", "error": "no page"}

    try:
        info = page.run_js("""
            const inputs = [...document.querySelectorAll('input:not([type="hidden"])')]
                .filter(el => el.offsetParent !== null)
                .map(el => ({type: el.type, name: el.name, id: el.id, placeholder: el.placeholder}));
            const buttons = [...document.querySelectorAll('button, a, [role="button"]')]
                .filter(el => el.offsetParent !== null)
                .map(el => (el.innerText || el.textContent || '').trim().slice(0, 80))
                .filter(Boolean)
                .slice(0, 10);
            return {url: location.href, title: document.title, inputs, buttons};
        """)
        return info or {}
    except Exception:
        return {"url": page.url, "title": "", "error": "js failed"}
