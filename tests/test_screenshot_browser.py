"""Opt-in Chromium regression for the frozen public screenshot page."""

import os
from pathlib import Path
from urllib.parse import urlsplit

import pytest
from engine import (
    NewMatchOptions,
    NewSeat,
    apply_match_action,
    create_match,
    view_match,
)
from observation import online_observation

pytestmark = [
    pytest.mark.live,
    pytest.mark.skipif(
        os.environ.get("GAMEHUB_TEST_SCREENSHOT_BROWSER") != "1",
        reason="set GAMEHUB_TEST_SCREENSHOT_BROWSER=1 to use a local browser",
    ),
]

WEB = Path(__file__).resolve().parents[1] / "web"
ORIGIN = "http://kira-gamehub-render.invalid"


@pytest.mark.asyncio
async def test_reason_only_online_terminal_has_no_turn_or_draw():
    from playwright.async_api import async_playwright

    match = create_match(
        NewMatchOptions(
            id="terminal",
            kind="gomoku",
            now=1000,
            seed=7,
            seats=[
                NewSeat(kind="human", name="玩家1", joined=True, token="a"),
                NewSeat(kind="ai", name="在线 AI", joined=True, token="b"),
            ],
            autoplay_bots=False,
        )
    )
    moved = apply_match_action(
        match, 0, {"type": "move", "move": "H8"}, 1001, autoplay_bots=False
    )
    assert moved.ok
    snapshot = {
        "room_id": "room-terminal",
        "kind": "gomoku",
        "version": moved.match.version,
        "status": "playing",
        "view": view_match(moved.match, 0)["view"],
        "turn": {"seat": 1},
        "outcome": None,
        "chairs": [
            {"seat": 0, "occupied": True, "profile": {"kind": "human"}},
            {"seat": 1, "occupied": True, "profile": {"kind": "agent"}},
        ],
    }
    live = online_observation(snapshot)
    terminal = online_observation(
        {**snapshot, "status": "settled", "outcome": {"reason": "resign"}}
    )
    assert terminal["view"]["toPlay"] == 2  # The frozen board still points to seat 1.
    assert terminal["status"] == {
        "waitingOn": [],
        "outcome": None,
        "resultText": "对局结束 · 认输",
    }

    async def serve(route):
        url = urlsplit(route.request.url)
        target = (WEB / url.path.lstrip("/")).resolve()
        if (
            f"{url.scheme}://{url.netloc}" == ORIGIN
            and target.is_relative_to(WEB)
            and target.is_file()
        ):
            await route.fulfill(path=str(target))
        else:
            await route.abort()

    executable = os.environ.get("GAMEHUB_SCREENSHOT_BROWSER")
    async with async_playwright() as driver:
        browser = await driver.chromium.launch(
            **({"executable_path": executable} if executable else {})
        )
        try:
            page = await browser.new_page(
                reduced_motion="reduce", service_workers="block"
            )
            await page.route("**/*", serve)
            await page.goto(f"{ORIGIN}/screenshot.html")
            await page.evaluate("match => window.renderObservation(match)", live)
            assert await page.locator('#seats .seat.active[data-seat="1"]').count() == 1
            assert await page.locator("#seats .pill.think").count() == 1

            await page.evaluate("match => window.renderObservation(match)", terminal)
            assert await page.locator("#board-shell canvas").count() == 1
            assert await page.locator("#seats .seat").count() == 2
            turn_markers = page.locator(
                "#seats .seat.active, #seats .pill.think, #seats .wiggle"
            )
            assert await turn_markers.count() == 0
            assert await page.locator("#caption").text_content() == (
                f"room-terminal · 观战视角 · 版本 {terminal['version']} · 对局结束 · 认输"
            )
            assert "和局" not in await page.locator("#capture").inner_text()

            chess = create_match(
                NewMatchOptions(
                    id="chess-resign",
                    kind="chess",
                    now=1000,
                    seed=7,
                    seats=[
                        NewSeat(kind="human", name="玩家1", joined=True, token="a"),
                        NewSeat(kind="human", name="玩家2", joined=True, token="b"),
                    ],
                    autoplay_bots=False,
                )
            )
            from observation import local_observation

            chess_live = local_observation(chess)
            resigned = apply_match_action(
                chess, 0, {"type": "resign"}, 1001, autoplay_bots=False
            )
            assert resigned.ok
            chess_terminal = local_observation(resigned.match)
            assert not chess_terminal["view"]["over"]
            await page.evaluate("match => window.renderObservation(match)", chess_live)
            assert (
                await page.locator("#board-meta .ch-turn").text_content() == "白方行棋"
            )
            await page.evaluate(
                "match => window.renderObservation(match)", chess_terminal
            )
            assert (
                await page.locator("#board-meta .ch-turn").text_content() == "对局结束"
            )
            assert "认输" in await page.locator("#caption").text_content()
            assert "和棋" not in await page.locator("#capture").inner_text()
        finally:
            await browser.close()
