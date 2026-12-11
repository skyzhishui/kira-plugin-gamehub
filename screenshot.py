"""On-demand, network-isolated rendering of a frozen public match view."""

from __future__ import annotations

import asyncio
import json
import os
from collections.abc import Awaitable, Callable
from pathlib import Path
from urllib.parse import unquote, urlsplit

try:
    from core.plugin import logger as _LOG
except ImportError:  # Standalone plugin use without the KiraAI host.
    import logging

    _LOG = logging.getLogger(__name__)

_GATE = asyncio.Semaphore(1)
_WEB = Path(__file__).resolve().parent / "web"
_ORIGIN = "http://gamehub-render.invalid"
_CAPTURE_TIMEOUT = 30
_CLEANUP_TIMEOUT = 2
_FAILURE_MESSAGE = "观战截图生成失败，请检查截图组件及浏览器安装后重试。"


class ScreenshotError(Exception):
    """Safe user-facing rendering failure; never include browser/remote payloads."""


async def _cleanup(operation: Callable[[], Awaitable[None]], stage: str) -> bool:
    async def run() -> bool:
        try:
            await operation()
            return True
        except Exception as exc:  # noqa: BLE001 - browser errors may contain sensitive payloads
            _LOG.warning(
                "Screenshot failed: stage=%s error=%s", stage, type(exc).__name__
            )
            return False

    task = asyncio.create_task(run())
    try:
        # Unlike wait_for, wait does not wait for the operation to acknowledge cancellation.
        done, _ = await asyncio.wait({task}, timeout=_CLEANUP_TIMEOUT)
        if task in done:
            return task.result()
        _LOG.warning("Screenshot failed: stage=%s error=TimeoutError", stage)
        return False
    finally:
        if not task.done():
            task.cancel()


async def render_screenshot(observation: dict) -> bytes:
    try:
        from playwright.async_api import async_playwright
    except ImportError as exc:
        _LOG.warning("Screenshot failed: stage=dependency error=%s", type(exc).__name__)
        raise ScreenshotError(
            "截图组件未安装，请管理员按 GameHub README 安装截图依赖。"
        ) from None

    stage = "queue"
    acquired = False
    driver = browser = None

    async def capture():
        nonlocal stage, acquired, driver, browser
        await _GATE.acquire()
        acquired = True
        stage = "driver_start"
        driver = await async_playwright().start()
        stage = "browser_launch"
        executable = os.environ.get("GAMEHUB_SCREENSHOT_BROWSER")
        browser = await driver.chromium.launch(
            **({"executable_path": executable} if executable else {})
        )
        stage = "render"
        page = await browser.new_page(
            viewport={"width": 1200, "height": 1050},
            device_scale_factor=1,
            reduced_motion="reduce",
            service_workers="block",
        )

        async def serve(route):
            url = urlsplit(route.request.url)
            relative = unquote(url.path).lstrip("/")
            path = (_WEB / relative).resolve()
            if (
                f"{url.scheme}://{url.netloc}" != _ORIGIN
                or not path.is_relative_to(_WEB)
                or not path.is_file()
            ):
                await route.abort()
                return
            await route.fulfill(path=str(path))

        await page.route("**/*", serve)
        # JSON is passed as an argument, never interpolated into executable JS/HTML.
        await page.goto(_ORIGIN + "/screenshot.html", wait_until="load")
        await page.evaluate(
            "view => window.renderObservation(view)",
            json.loads(json.dumps(observation, ensure_ascii=False)),
        )
        return await page.locator("#capture").screenshot(
            type="png", animations="disabled"
        )

    browser_closed = driver_stopped = True
    try:
        # Includes queueing time, browser startup, asset decoding and capture.
        image = await asyncio.wait_for(capture(), _CAPTURE_TIMEOUT)
    except asyncio.CancelledError:
        raise
    except Exception as exc:  # noqa: BLE001 - only the exception class is safe to log
        _LOG.warning("Screenshot failed: stage=%s error=%s", stage, type(exc).__name__)
        raise ScreenshotError(_FAILURE_MESSAGE) from None
    finally:
        try:
            try:
                if browser is not None:
                    browser_closed = await _cleanup(browser.close, "browser_close")
            finally:
                if driver is not None:
                    driver_stopped = await _cleanup(driver.stop, "driver_stop")
        finally:
            if acquired:
                _GATE.release()

    if not browser_closed or not driver_stopped:
        raise ScreenshotError(_FAILURE_MESSAGE) from None
    return image
