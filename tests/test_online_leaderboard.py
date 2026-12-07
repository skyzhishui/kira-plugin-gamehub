"""Authoritative leaderboard proxy: read-only, bounded, and credential-free."""

from __future__ import annotations

import importlib
import sys
from pathlib import Path
from types import ModuleType, SimpleNamespace

import pytest

import online
from online import OnlineError, OnlineLink, _Role

HUMAN = "id_" + "h" * 22
PLUGIN_ROOT = Path(__file__).resolve().parents[1]
fastapi = pytest.importorskip("fastapi")
httpx = pytest.importorskip("httpx")


def _human_link(tmp_path) -> OnlineLink:
    link = OnlineLink(tmp_path)
    link._install = object()  # sentinel: this test never reaches the transport
    human = _Role("human", HUMAN, socket=SimpleNamespace(closed=False))
    human.ready.set()
    link._roles = {"human": human}
    return link


def _capture(link: OnlineLink, page: dict):
    seen = []

    async def request(
        role, path, *, body=None, rid=None, query=None, before_send=None, raw_body=None
    ):
        seen.append((role.kind, path, body, query))
        return dict(page)

    link._request = request
    return seen


def _page(**overrides) -> dict:
    page = {
        "kind": "all",
        "entries": [
            {
                "rank": 1,
                "identity_id": "id_" + "a" * 22,
                "display": "Alpha",
                "points": 99,
            },
            {
                "rank": 2,
                "identity_id": "id_" + "b" * 22,
                "display": "Beta",
                "points": 42,
            },
        ],
        "total": 2,
        "limit": 50,
        "offset": 0,
    }
    page.update(overrides)
    return page


@pytest.mark.asyncio
async def test_leaderboard_reads_the_authoritative_endpoint(tmp_path):
    link = _human_link(tmp_path)
    seen = _capture(link, _page())

    page = await link.leaderboard("all", 50, 0)

    assert seen == [
        ("human", "/v1/leaderboard", None, {"kind": "all", "limit": 50, "offset": 0})
    ]
    assert page == _page()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "kind", ["all", "gomoku", "reversi", "chess", "uno", "doudizhu", "aeroplane"]
)
async def test_leaderboard_kind_passes_through(tmp_path, kind):
    link = _human_link(tmp_path)
    _capture(link, _page(kind=kind, limit=10, offset=20))
    assert (await link.leaderboard(kind, 10, 20))["kind"] == kind


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args",
    [
        ("bogus", 50, 0),
        ("all", 0, 0),
        ("all", 51, 0),
        ("all", True, 0),
        ("all", 50, -1),
        ("all", 50, 1_000_001),
        ("all", 50, 1 << 63),
        ("all", 50, True),
    ],
)
async def test_leaderboard_rejects_out_of_bounds_params_before_network(tmp_path, args):
    link = _human_link(tmp_path)
    seen = _capture(link, _page())
    with pytest.raises(OnlineError, match="invalid_request"):
        await link.leaderboard(*args)
    assert seen == []


@pytest.mark.asyncio
async def test_leaderboard_malformed_reply_is_a_protocol_error(tmp_path):
    link = _human_link(tmp_path)
    cases = [
        _page(kind="bogus"),
        _page(entries="nope"),
        _page(total=-1),
        _page(total=1 << 63),
        _page(limit=0),
        _page(offset=-1),
        _page(entries=[{"rank": 0, "identity_id": HUMAN, "display": "X", "points": 1}]),
        _page(
            entries=[
                {"rank": 1, "identity_id": "not-a-uid", "display": "X", "points": 1}
            ]
        ),
        _page(entries=[{"rank": 1, "identity_id": HUMAN, "display": 3, "points": 1}]),
        _page(
            entries=[{"rank": 1, "identity_id": HUMAN, "display": "X", "points": "9"}]
        ),
        _page(
            entries=[{"rank": 1, "identity_id": HUMAN, "display": "X", "points": True}]
        ),
        _page(
            entries=[
                {"rank": 1, "identity_id": HUMAN, "display": "X", "points": 1 << 63}
            ]
        ),
        _page(
            entries=[
                {
                    "rank": 1,
                    "identity_id": HUMAN,
                    "display": "ghb_" + "x" * 43,
                    "points": 1,
                }
            ]
        ),
    ]
    for page in cases:
        _capture(link, page)
        with pytest.raises(OnlineError, match="remote_protocol"):
            await link.leaderboard("all", 50, 0)


@pytest.mark.asyncio
async def test_leaderboard_offset_cap_does_not_cap_scores_or_total(tmp_path):
    link = _human_link(tmp_path)
    page = _page(
        offset=1_000_000,
        total=2_000_000,
        entries=[
            {
                "rank": 1,
                "identity_id": HUMAN,
                "display": "X",
                "points": 2_000_000,
            }
        ],
    )
    _capture(link, page)
    result = await link.leaderboard("all", 50, 1_000_000)
    assert result["offset"] == 1_000_000
    assert result["total"] == 2_000_000
    assert result["entries"][0]["points"] == 2_000_000


@pytest.mark.asyncio
async def test_leaderboard_value_bound_is_the_browser_safe_integer(tmp_path):
    """A page at the JS safe-integer bound is echoed; one above it is rejected."""
    link = _human_link(tmp_path)
    bound = (1 << 53) - 1
    _capture(
        link,
        _page(
            total=bound,
            entries=[{"rank": 1, "identity_id": HUMAN, "display": "X", "points": bound}],
        ),
    )
    result = await link.leaderboard("all", 50, 0)
    assert result["total"] == bound
    assert result["entries"][0]["points"] == bound

    for page in (
        _page(total=1 << 53),
        _page(
            entries=[
                {"rank": 1, "identity_id": HUMAN, "display": "X", "points": 1 << 53}
            ]
        ),
    ):
        _capture(link, page)
        with pytest.raises(OnlineError, match="remote_protocol"):
            await link.leaderboard("all", 50, 0)


@pytest.mark.asyncio
async def test_leaderboard_never_re_sorts_or_re_scores_the_authority(tmp_path):
    """The server is the only ranker/scorer: the plugin echoes its order."""
    link = _human_link(tmp_path)
    page = _page(
        entries=[
            {"rank": 5, "identity_id": "id_" + "a" * 22, "display": "Mid", "points": 10},
            {"rank": 1, "identity_id": "id_" + "b" * 22, "display": "Top", "points": 3},
            {"rank": 3, "identity_id": "id_" + "c" * 22, "display": "Low", "points": 90},
        ]
    )
    _capture(link, page)
    result = await link.leaderboard("all", 50, 0)
    assert [row["rank"] for row in result["entries"]] == [5, 1, 3]
    assert [row["points"] for row in result["entries"]] == [10, 3, 90]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("raw_kind", "expected"),
    [
        ("human", "human"),
        ("agent", "agent"),
        (None, None),
        ("bot", None),
        ("", None),
        (1, None),
    ],
)
async def test_leaderboard_retains_only_authoritative_kinds(
    tmp_path, raw_kind, expected
):
    link = _human_link(tmp_path)
    entry = {"rank": 1, "identity_id": HUMAN, "display": "Nick", "points": 7}
    if raw_kind is not None:
        entry["kind"] = raw_kind
    page = _page(entries=[entry])
    _capture(link, page)
    result = await link.leaderboard("all", 50, 0)
    if expected is None:
        assert "kind" not in result["entries"][0]
    else:
        assert result["entries"][0]["kind"] == expected


@pytest.mark.asyncio
async def test_leaderboard_omits_kind_without_inferring_from_uid_or_display(tmp_path):
    link = _human_link(tmp_path)
    page = _page(
        entries=[
            {
                "rank": 1,
                "identity_id": "id_" + "a" * 22,
                "display": "Agent Smith",
                "points": 9,
            },
            {
                "rank": 2,
                "identity_id": "id_" + "a" * 22,
                "display": "玩家",
                "points": 8,
            },
        ]
    )
    _capture(link, page)
    result = await link.leaderboard("all", 50, 0)
    assert all("kind" not in row for row in result["entries"])


@pytest.mark.asyncio
async def test_leaderboard_keeps_nickname_and_adds_kind(tmp_path):
    """Rows are rank/identity_id/display/points plus optional kind."""
    link = _human_link(tmp_path)
    page = _page(
        entries=[
            {
                "rank": 1,
                "identity_id": "id_" + "a" * 22,
                "display": "爱丽丝",
                "kind": "human",
                "points": 9,
            },
            {
                "rank": 2,
                "identity_id": "id_" + "b" * 22,
                "display": "诺里",
                "kind": "agent",
                "points": 8,
            },
            {
                "rank": 3,
                "identity_id": "id_" + "c" * 22,
                "display": "无名",
                "kind": None,
                "points": 7,
            },
        ]
    )
    _capture(link, page)
    result = await link.leaderboard("all", 50, 0)
    assert result["entries"] == [
        {
            "rank": 1,
            "identity_id": "id_" + "a" * 22,
            "display": "爱丽丝",
            "kind": "human",
            "points": 9,
        },
        {
            "rank": 2,
            "identity_id": "id_" + "b" * 22,
            "display": "诺里",
            "kind": "agent",
            "points": 8,
        },
        {
            "rank": 3,
            "identity_id": "id_" + "c" * 22,
            "display": "无名",
            "points": 7,
        },
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "entry",
    [
        {"rank": 1, "identity_id": HUMAN, "points": 7},
        {"rank": 1, "identity_id": HUMAN, "display": None, "points": 7},
        {"rank": 1, "identity_id": HUMAN, "display": 7, "points": 7},
        {"rank": 1, "identity_id": HUMAN, "display": "x" * 81, "points": 7},
    ],
)
async def test_leaderboard_requires_a_latest_display(tmp_path, entry):
    link = _human_link(tmp_path)
    _capture(link, _page(entries=[entry]))
    with pytest.raises(OnlineError, match="remote_protocol"):
        await link.leaderboard("all", 50, 0)


@pytest.mark.asyncio
async def test_leaderboard_page_never_exceeds_the_requested_limit(tmp_path):
    link = _human_link(tmp_path)
    page = _page(
        limit=1,
        entries=[
            {"rank": 1, "identity_id": HUMAN, "display": "X", "points": 1},
            {"rank": 2, "identity_id": HUMAN, "display": "Y", "points": 2},
        ],
    )
    _capture(link, page)
    with pytest.raises(OnlineError, match="remote_protocol"):
        await link.leaderboard("all", 1, 0)


@pytest.mark.asyncio
async def test_leaderboard_does_not_strip_unknown_envelope_fields(tmp_path):
    """Only the contract fields leave the backend; extra wire keys never leak."""
    link = _human_link(tmp_path)
    page = _page(
        entries=[
            {
                "rank": 1,
                "identity_id": HUMAN,
                "display": "X",
                "points": 1,
                "token": "ghb_" + "x" * 43,
            }
        ]
    )
    _capture(link, page)
    result = await link.leaderboard("all", 50, 0)
    assert result["entries"] == [
        {"rank": 1, "identity_id": HUMAN, "display": "X", "points": 1}
    ]
    assert "token" not in result["entries"][0]


@pytest.mark.asyncio
async def test_leaderboard_requires_a_connected_human_role(tmp_path):
    link = OnlineLink(tmp_path)
    with pytest.raises(OnlineError) as error:
        await link.leaderboard("all", 50, 0)
    assert (error.value.code, error.value.status) == ("not_configured", 409)

    link = _human_link(tmp_path)
    link._roles["human"].ready.clear()
    with pytest.raises(OnlineError) as error:
        await link.leaderboard("all", 50, 0)
    assert (error.value.code, error.value.status) == ("not_connected", 503)

    # A saved but disconnected installation stays "not connected", not unregistered.
    link = OnlineLink(tmp_path)
    link._install = object()
    link._saved_install = object()
    with pytest.raises(OnlineError) as error:
        await link.leaderboard("all", 50, 0)
    assert (error.value.code, error.value.status) == ("not_connected", 503)

    # A closed link never reaches the transport.
    link = _human_link(tmp_path)
    link._closed = True
    with pytest.raises(OnlineError) as error:
        await link.leaderboard("all", 50, 0)
    assert (error.value.code, error.value.status) == ("online_unavailable", 503)


class _FakeLink:
    def __init__(self, *, result=None, error=None):
        self.result, self.error = result, error
        self.calls = []

    async def leaderboard(self, kind, limit, offset):
        self.calls.append((kind, limit, offset))
        if self.error is not None:
            raise self.error
        return self.result


@pytest.fixture
def facade_type(monkeypatch):
    """Import ``host.online_web`` the way the KiraAI suite does (as a plugin package)."""
    package = ModuleType("gamehub_leaderboard_test")
    package.__path__ = [str(PLUGIN_ROOT)]
    monkeypatch.setitem(sys.modules, package.__name__, package)
    monkeypatch.setitem(sys.modules, f"{package.__name__}.online", online)
    return importlib.import_module(f"{package.__name__}.host.online_web").OnlineWeb


def _app(facade_type, link, *, disable_auth=False):
    facade = facade_type(SimpleNamespace(online_link=link))
    app = fastapi.FastAPI()
    # Tests default to the authenticated WebUI; ``None`` leaves it unset so the
    # no-auth branch can be exercised too.
    if disable_auth is not None:
        app.state.disable_auth = disable_auth

    @app.get("/online/leaderboard")
    async def leaderboard(request: fastapi.Request):
        return await facade.leaderboard(request)

    return app


async def _get(facade_type, link, query="", *, disable_auth=False):
    transport = httpx.ASGITransport(
        app=_app(facade_type, link, disable_auth=disable_auth)
    )
    async with httpx.AsyncClient(
        transport=transport, base_url="https://kira.example"
    ) as client:
        return await client.get(f"/online/leaderboard{query}")


@pytest.mark.asyncio
async def test_leaderboard_route_uses_existing_envelope_and_defaults(facade_type):
    link = _FakeLink(result=_page())
    response = await _get(facade_type, link)
    assert response.status_code == 200
    assert response.headers["Cache-Control"] == "no-store"
    assert response.json() == {"ok": True, "data": _page(), "error": ""}
    assert link.calls == [("all", 50, 0)]

    response = await _get(facade_type, link, "?kind=uno&limit=10&offset=20")
    assert response.status_code == 200
    assert link.calls[-1] == ("uno", 10, 20)

    # The offset cap is inclusive; the server's page window matches it.
    response = await _get(facade_type, link, "?offset=1000000")
    assert response.status_code == 200
    assert link.calls[-1] == ("all", 50, 1_000_000)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "query",
    [
        "?kind=bogus",
        "?limit=0",
        "?limit=51",
        "?limit=abc",
        "?offset=-1",
        "?offset=abc",
        "?offset=1000001",
        "?offset=9223372036854775808",
        "?extra=1",
        "?limit=1&limit=2",
        f"?offset={'9' * 5000}",
        f"?limit={'9' * 5000}",
    ],
)
async def test_leaderboard_route_rejects_bad_query(facade_type, query):
    link = _FakeLink(result=_page())
    response = await _get(facade_type, link, query)
    assert response.status_code == 400
    body = response.json()
    assert body["ok"] is False and body["code"] == "invalid_request"
    assert link.calls == []


@pytest.mark.asyncio
@pytest.mark.parametrize("disable_auth", [True, None])
async def test_leaderboard_route_hidden_in_no_auth_mode(facade_type, disable_auth):
    """A no-auth sentinel must not read a previously configured account's ranking."""
    link = _FakeLink(result=_page())
    response = await _get(facade_type, link, disable_auth=disable_auth)
    assert response.status_code == 503
    body = response.json()
    assert body["ok"] is False and body["code"] == "online_unavailable"
    assert link.calls == []

    # Query validation still runs first: a bad query is 400, not 503.
    response = await _get(facade_type, link, "?kind=bogus", disable_auth=disable_auth)
    assert response.status_code == 400
    assert response.json()["code"] == "invalid_request"
    assert link.calls == []


@pytest.mark.asyncio
async def test_leaderboard_route_surfaces_unsupported_and_offline(facade_type):
    link = _FakeLink(error=OnlineError("unsupported_command", 501))
    response = await _get(facade_type, link)
    assert response.status_code == 501
    body = response.json()
    assert body["ok"] is False and body["code"] == "unsupported_command"

    response = await _get(facade_type, None)
    assert response.status_code == 503
    assert response.json()["code"] == "online_unavailable"


@pytest.mark.asyncio
async def test_leaderboard_route_surfaces_remote_offline(facade_type):
    link = _FakeLink(error=OnlineError("remote_unavailable", 502))
    response = await _get(facade_type, link)
    assert response.status_code == 502
    body = response.json()
    assert body["code"] == "remote_unavailable"
    assert "token" not in str(body).lower()