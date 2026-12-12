import asyncio
import sys
from types import ModuleType, SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
import screenshot

pytestmark = pytest.mark.asyncio

_SECRET = "private board /private/browser/path browser payload"
_FAILURE = "观战截图生成失败，请检查截图组件及浏览器安装后重试。"


@pytest.fixture
def runtime(monkeypatch):
    capture = AsyncMock(return_value=b"PNG")
    page = SimpleNamespace(
        route=AsyncMock(),
        goto=AsyncMock(),
        evaluate=AsyncMock(),
        locator=Mock(return_value=SimpleNamespace(screenshot=capture)),
    )
    browser = SimpleNamespace(new_page=AsyncMock(return_value=page), close=AsyncMock())
    driver = SimpleNamespace(
        chromium=SimpleNamespace(launch=AsyncMock(return_value=browser)),
        stop=AsyncMock(),
    )
    playwright = ModuleType("playwright")
    playwright.__path__ = []
    api = ModuleType("playwright.async_api")
    api.async_playwright = Mock(
        return_value=SimpleNamespace(start=AsyncMock(return_value=driver))
    )
    monkeypatch.setitem(sys.modules, "playwright", playwright)
    monkeypatch.setitem(sys.modules, "playwright.async_api", api)
    monkeypatch.setattr(screenshot, "_GATE", asyncio.Semaphore(1))
    return page, browser, driver


def _assert_safe_logs(caplog, *diagnostics):
    records = [
        record
        for record in caplog.records
        if record.name == screenshot._LOG.name
        and record.getMessage().startswith("Screenshot failed:")
    ]
    assert [record.getMessage() for record in records] == [
        f"Screenshot failed: stage={stage} error={error}"
        for stage, error in diagnostics
    ]
    assert all(not record.exc_info for record in records)
    assert _SECRET not in caplog.text


@pytest.mark.asyncio
async def test_success_returns_png_after_cleanup(runtime, caplog):
    _, browser, driver = runtime

    assert await screenshot.render_screenshot({}) == b"PNG"

    browser.close.assert_awaited_once()
    driver.stop.assert_awaited_once()
    assert not screenshot._GATE.locked()
    _assert_safe_logs(caplog)


@pytest.mark.parametrize("late", [False, True])
async def test_cancel_during_driver_start_retains_cleanup_ownership(
    runtime, monkeypatch, late
):
    _, browser, driver = runtime
    entered, release = asyncio.Event(), asyncio.Event()
    manager = sys.modules["playwright.async_api"].async_playwright.return_value

    async def start():
        entered.set()
        await release.wait()
        return driver

    manager.start.side_effect = start
    monkeypatch.setattr(screenshot, "_CLEANUP_TIMEOUT", 0.01)
    task = asyncio.create_task(screenshot.render_screenshot({}))
    await entered.wait()
    task.cancel()
    if late:
        with pytest.raises(asyncio.CancelledError):
            await task
        assert screenshot._PENDING_CLEANUP
    release.set()
    if not late:
        with pytest.raises(asyncio.CancelledError):
            await task
    if screenshot._PENDING_CLEANUP:
        await asyncio.gather(*screenshot._PENDING_CLEANUP)
    driver.stop.assert_awaited_once()
    browser.new_page.assert_not_awaited()
    assert not screenshot._GATE.locked()


async def test_renderer_routes_only_local_assets_and_passes_snapshot_as_data(runtime):
    page, _, _ = runtime
    snapshot = {"name": "</script><script>window.notExecuted=true</script>"}
    await screenshot.render_screenshot(snapshot)
    script, argument = page.evaluate.await_args.args
    assert script == "view => window.renderObservation(view)"
    assert argument == snapshot and argument is not snapshot
    serve = page.route.await_args.args[1]
    for url, allowed in (
        (screenshot._ORIGIN + "/screenshot.html", True),
        ("https://example.org/screenshot.html", False),
        (screenshot._ORIGIN + "/%2e%2e/screenshot.py", False),
    ):
        route = SimpleNamespace(
            request=SimpleNamespace(url=url), abort=AsyncMock(), fulfill=AsyncMock()
        )
        await serve(route)
        assert route.fulfill.await_count == int(allowed)
        assert route.abort.await_count == int(not allowed)


async def test_queue_timeout_does_not_take_or_release_busy_gate(monkeypatch, runtime):
    _, browser, _ = runtime
    monkeypatch.setattr(screenshot, "_CAPTURE_TIMEOUT", 0.02)
    await screenshot._GATE.acquire()
    try:
        with pytest.raises(screenshot.ScreenshotError, match="生成失败"):
            await screenshot.render_screenshot({})
        assert screenshot._GATE.locked()
        browser.new_page.assert_not_awaited()
    finally:
        screenshot._GATE.release()


@pytest.mark.asyncio
async def test_missing_playwright_is_reported_safely(monkeypatch, caplog):
    monkeypatch.setitem(sys.modules, "playwright.async_api", None)

    with pytest.raises(screenshot.ScreenshotError) as caught:
        await screenshot.render_screenshot({"board": _SECRET})

    assert (
        str(caught.value) == "截图组件未安装，请管理员按 GameHub README 安装截图依赖。"
    )
    _assert_safe_logs(caplog, ("dependency", "ModuleNotFoundError"))


@pytest.mark.asyncio
async def test_render_failure_preserved_and_cleanup_errors_are_safe(runtime, caplog):
    page, browser, driver = runtime
    page.evaluate.side_effect = RuntimeError(_SECRET)
    browser.close.side_effect = ValueError(_SECRET)

    with pytest.raises(screenshot.ScreenshotError) as caught:
        await screenshot.render_screenshot({"board": _SECRET})

    assert str(caught.value) == _FAILURE
    page.locator.assert_not_called()
    browser.close.assert_awaited_once()
    driver.stop.assert_awaited_once()
    _assert_safe_logs(
        caplog, ("render", "RuntimeError"), ("browser_close", "ValueError")
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("stage", ["browser_close", "driver_stop"])
async def test_cleanup_failure_discards_successful_capture(runtime, caplog, stage):
    page, browser, driver = runtime
    operation = browser.close if stage == "browser_close" else driver.stop
    operation.side_effect = RuntimeError(_SECRET)

    with pytest.raises(screenshot.ScreenshotError) as caught:
        await screenshot.render_screenshot({"board": _SECRET})

    assert str(caught.value) == _FAILURE
    page.locator.assert_called_once_with("#capture")
    browser.close.assert_awaited_once()
    driver.stop.assert_awaited_once()
    _assert_safe_logs(caplog, (stage, "RuntimeError"))


@pytest.mark.asyncio
@pytest.mark.parametrize("capture_times_out", [False, True])
async def test_cleanup_timeout_does_not_wait_for_cancellation_ack(
    monkeypatch,
    runtime,
    caplog,
    capture_times_out,
):
    page, browser, driver = runtime
    monkeypatch.setattr(screenshot, "_CLEANUP_TIMEOUT", 0.02)
    release_close = asyncio.Event()
    close_finished = asyncio.Event()

    async def slow_close():
        try:
            try:
                await asyncio.Future()
            except asyncio.CancelledError:
                await release_close.wait()
        finally:
            close_finished.set()

    async def slow_render(*args):
        await asyncio.Future()

    browser.close.side_effect = slow_close
    if capture_times_out:
        monkeypatch.setattr(screenshot, "_CAPTURE_TIMEOUT", 0.02)
        page.evaluate.side_effect = slow_render

    try:
        with pytest.raises(screenshot.ScreenshotError) as caught:
            await asyncio.wait_for(screenshot.render_screenshot({"board": _SECRET}), 1)

        assert str(caught.value) == _FAILURE
        assert not close_finished.is_set()
        browser.close.assert_awaited_once()
        driver.stop.assert_awaited_once()
        assert not screenshot._GATE.locked()
        diagnostics = [("render", "TimeoutError")] if capture_times_out else []
        _assert_safe_logs(caplog, *diagnostics, ("browser_close", "TimeoutError"))
    finally:
        release_close.set()
        if browser.close.await_count:
            await asyncio.wait_for(close_finished.wait(), 1)


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel_during_cleanup", [False, True])
async def test_cancelled_render_does_not_produce_image(
    runtime, caplog, cancel_during_cleanup
):
    page, browser, driver = runtime
    pending = asyncio.Event()

    async def block(*args):
        pending.set()
        await asyncio.Future()

    operation = browser.close if cancel_during_cleanup else page.evaluate
    operation.side_effect = block
    task = asyncio.create_task(screenshot.render_screenshot({"board": _SECRET}))

    try:
        await asyncio.wait_for(pending.wait(), 1)
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 1)

    browser.close.assert_awaited_once()
    driver.stop.assert_awaited_once()
    assert not screenshot._GATE.locked()
    _assert_safe_logs(caplog)
