from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from host.settings import Settings
from host.tool_access import tool_access_allowed


def _event(sid, *uids, group_id=None):
    return SimpleNamespace(
        sid=sid,
        messages=[
            SimpleNamespace(sender=SimpleNamespace(user_id=uid), group=SimpleNamespace(group_id=group_id))
            for uid in uids
        ],
    )


@pytest.mark.parametrize("sid", ["gamehub:gm:room", "gamehub:gm:lobby", "gamehub:gm:onlineroom-shared"])
def test_default_gamehub_sessions_are_allowed_without_a_sender(sid):
    assert tool_access_allowed(Settings(None), _event(sid))


@pytest.mark.parametrize("sid", ["qq:gm:external", "gamehub:gm:onlineroom-other", "gamehub:gm:room-extra"])
def test_unlisted_sessions_are_denied_by_default(sid):
    assert not tool_access_allowed(Settings(None), _event(sid, "user"))


def test_either_allowlist_matches_independently():
    settings = Settings({"section_tool_access": {
        "tool_allowed_uids": ["first", "second"],
        "tool_allowed_session_ids": ["qq:gm:allowed"],
    }})
    assert tool_access_allowed(settings, _event("qq:gm:other", "second"))
    assert tool_access_allowed(settings, _event("qq:gm:allowed", "other"))
    assert not tool_access_allowed(settings, _event("qq:gm:other", "second", "other"))
    assert not tool_access_allowed(settings, _event("gamehub:gm:room", "other"))


def test_uid_sid_and_group_id_are_not_interchangeable():
    settings = Settings({"tool_allowed_uids": ["qq:gm:group", "group"], "tool_allowed_session_ids": ["session"]})
    assert not tool_access_allowed(settings, _event("qq:gm:group", "session", group_id="group"))


def test_explicit_empty_lists_deny_even_default_gamehub_sessions():
    settings = Settings({"tool_allowed_uids": [], "tool_allowed_session_ids": []})
    assert not tool_access_allowed(settings, _event("gamehub:gm:room", "admin"))


def test_schema_defaults_match_runtime_defaults():
    schema = json.loads((Path(__file__).resolve().parents[1] / "schema.json").read_text(encoding="utf-8"))
    fields = schema["section_tool_access"]["fields"]
    settings = Settings(None)
    assert settings.tool_allowed_uids == fields["tool_allowed_uids"]["default"] == []
    assert settings.tool_allowed_session_ids == fields["tool_allowed_session_ids"]["default"]
