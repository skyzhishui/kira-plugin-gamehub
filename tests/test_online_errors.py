"""Authority error codes must keep their own status semantics."""

from __future__ import annotations

from online import _server_error


def test_oversize_rate_limit_stays_413():
    error = _server_error("rate_limited")
    assert (error.code, error.status) == ("rate_limited", 413)


def test_transport_rate_limit_is_429_not_remote_error():
    error = _server_error("request_rate_limited")
    assert (error.code, error.status) == ("request_rate_limited", 429)


def test_unknown_code_is_a_502_remote_error():
    error = _server_error("not_a_real_code")
    assert (error.code, error.status) == ("remote_error", 502)