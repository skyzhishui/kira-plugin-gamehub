# Host adapter contract (KiraAI)

The [shared engine](../README.md#shared-engine-maintenance) does not depend on
KiraAI at runtime. KiraAI integration lives chiefly in `main.py`, `host/` and
`adapter/`; orchestration modules such as `director.py` and `game_agent.py`
also use host interfaces.

```
kira-plugin-gamehub/
├── main.py                 # lifecycle, tools, hooks, adapter and route registration
├── engine/                 # shared rules, snapshots and view projections
├── room.py                 # in-memory authoritative match state
├── modes.py                # pure mode/role/driver helpers
├── assistance.py           # difficulty + ranked moves
├── plan.py                 # pure plan helpers
├── identity.py             # shared nickname cap (MAX_NICKNAME_LEN)
├── agent_history.py        # per-(match, seat) transcript
├── targets.py              # sid parsing / session routing
├── talk.py                 # table talk notices
├── notice_judge.py         # local rules for key events
├── context.py              # board context text for prompts
├── tools.py                # 4 chat tools (plain functions)
├── tools_turn.py           # turn-scoped tools play_<match>/state_<match>
├── director.py             # notice-driven turn director + watchdog
├── game_agent.py           # plugin-owned LLM move loop (KiraAI client adapter)
├── host/
│   ├── bridge.py           # outbound sink + match WS hub
│   ├── session.py          # adapter metadata and dedicated session row
│   ├── store.py            # private SQLite persistence (aiosqlite)
│   ├── group_chat.py       # native group events and match-scoped routing
│   ├── notices.py          # notice publishing (match-scoped for the game session)
│   ├── prompt.py           # @on.llm_request board-context injection
│   ├── avatar.py           # game_agent avatar (bundled default + upload)
│   ├── llm.py              # LLMRequest/tool_set adapter for game_agent
│   ├── runtime.py          # wires room/talk/director/agent/store
│   ├── spectator.py        # separate invite-only listener
│   └── web.py              # authenticated WebUI REST + WS handlers
└── adapter/                # plugin-owned lightweight IM adapter "gamehub"
    ├── manifest.json
    └── adapter.py
```

Import conventions:
- Plugin-root modules import engine as `from .engine ...` (production package).
- `host/*` imports plugin-root modules as `from ..room ...`.
- Engine's `_host_module` resolves the shared `modes` and `assistance` siblings
  as package or top-level modules. It returns `None` only if neither import
  is available. Tests normally have the plugin root on `sys.path`.
- Host-aware modules use `core.plugin.logger`; some, including the engine,
  fall back to standard-library logging for standalone use.

## Online authority boundary

An installation's human and agent have distinct identities, but cannot own two
seats in the same room. The authority rejects a second admission with HTTP 409
`installation_seated`. `/online` exposes only advisory room IDs under
`installation_seated_rooms` (the two paired views of the same seat count once;
spectating does not count). Successful `/online/agent/control` responses include
the same advisory list alongside `room_id`; the response is an acknowledgment,
not a state snapshot. The authority remains responsible for occupancy, takeover
and the paired `room.driver` display hint; the plugin keeps the local
`room.control {agent_driving}` toggle and never forwards it as an authority
grant.

Authenticated, writable browser sessions can send `room.resign` through
`/online/command` using exactly `{seat, expected_chair_epoch}` and an optional
request ID (`rid`). The plugin checks the current playing player seat before
forwarding to `POST /v1/rooms/{room}/resign` with that idempotency key; this is a
seat-scoped operation, not a turn action. The authority settles the room with
`outcome.reason = "resign"`. Spectators and read-only sessions cannot resign.

## Session & adapter

By default, WebUI-origin matches use a dedicated session to keep game notices
out of the user's regular WebChat session. An external notice target can be
configured; chat-origin matches route notices back to their starting session.

- Adapter platform/name: `gamehub`; manifest `{"name": "gamehub", ...}`.
- Session sid: `gamehub:gm:room` (one shared group, not one session per match).
- `main.py::GamehubPlugin._provision_adapter()`:
  1. best-effort stops instances of a stale adapter class and unregisters the
     old type (reload safety);
  2. `await ctx.register_adapter("./adapter")` (registers the platform type);
  3. `await ctx.adapter_mgr.register_adapter(adapter_info())`;
  4. `await ensure_game_session(ctx)` →
     `ctx.db.save_chat_session("gamehub:gm:room", kind="im", title="游戏中心", data={"gamehub": True})`.
- `ctx.register_adapter` and `ctx.unregister_adapter` resolve plugin ownership
  from the calling module; the lifecycle calls are made from `main.py`.
- `terminate()` stops the spectator listener and game runtime, then calls
  `ctx.unregister_adapter("gamehub")`; the host stops adapter instances before
  unregistering the type.
- The adapter's `IMCapability.send_direct_message(user_id, chain)` /
  `send_group_message` forwards to `host.bridge.emit_outbound(sid, chain)`;
  it advertises text only and does not receive from an external platform.
  `host/group_chat.py` publishes native inbound events for the match window.
- The outbound sink (`GamehubRuntime._on_outbound`) is kept as the adapter
  bridge but **never writes a chat-window line**. The adapter cannot tell which
  match a reply belongs to. Window attribution happens in the
  `ON_MESSAGE_SENT` hook instead (see "Reply attribution" below).
- `host/bridge.py`:
  ```python
  def set_outbound_sink(fn): ...
  async def emit_outbound(sid: str, chain) -> None: ...
  class MatchWSHub: subscribe/unsubscribe/broadcast(match_id, payload)
  ws_hub = MatchWSHub()
  ```

## Reply attribution and the match chat window

The shared `gamehub:gm:room` session serves every match, so a reply cannot be
attributed by session id or by "the active room". Attribution is carried by the
trigger itself:

- Room-scoped triggers into the shared session carry their match in
  `KiraIMMessage.extra["match_id"]`:
  - player lines from `GamehubApi.chat_send` (`host/group_chat.publish_chat`,
    `extra.gamehub_role = "player"`). The request must include `match_id`;
    the server never guesses the room from another active page match.
    Finished rooms remain writable by explicit id;
  - notices for a match (`host/notices.send_notice(..., match_id=...)` builds the
    event with `host/group_chat.build_notice_event`, so the match rides in
    `extra`). Notices for other sessions keep the stock `ctx.publish_notice`
    path unchanged.
- `POST /notice-test` accepts an optional `match_id` to diagnose that room's
  effective target. Without an id it uses the active page match, if any. A
  diagnostic with no room does not write to a match window.
- Guest chat and buffered `game_agent` speech (`publish_agent_say`) carry
  `gamehub_role = "spectator"` in host context. Neither triggers a reply or
  selects a target.
- Routing (`host/group_chat.route_group_message`): the trigger flushes through
  `ctx.flush_session_messages(GAME_SID, filter_fn=...)` with one owner per
  batch:
  - a scoped trigger drains only events with its own `match_id` (player lines,
    notices, and that room's spectator context). Unscoped events never ride into
    a match's batch, and other rooms' lines stay buffered;
  - an unscoped trigger (a diagnostic or legacy notice) drains only unscoped
    events. It never takes a scoped player or notice line of any room.
- Match scope per hook (`host/prompt.py::hook_scope`, computed once from the
  batch that triggered the hook):
  - on `GAME_SID`, the scope is `trigger_match_id(batch)`. It must name one
    match, and only that match's live grant is exposed, may submit, has its
    run marks and silence clock updated, and contributes its board and stage
    events to the request. An unscoped or mixed batch resolves to nothing: no
    grant, no tools, no board, and no lifecycle updates for any match;
  - on any other session (external notice targets, chat-origin seats), the
    scope is `None` and the pre-existing session-wide lookups are kept
    unchanged (`director.active_grant_for(sid)`, `tools_for(sid)`, session run
    marks). External notices do not carry a `match_id`.
  - **Known limitation (external sessions, not isolated):** when several
    grants share one external notice target, the session-wide paths still pick
    the first live grant (`tools_for` offers one grant's surface, and
    `active_grant_for` returns the first match). Only that grant can be
    nudged, and session run marks are shared.
- Delivery (`main.py::record_window_reply`, `@on.message_sent`): the hook runs
  after each delivered text reply with `(batch_event, action, result)`.
  `host/group_chat.trigger_match_id(batch)` returns the match only when every
  trigger in the batch is scoped to the same match. Otherwise nothing is
  written. A failed delivery (`result.ok` false) is never mirrored. On the
  online lobby/room sessions the same hook instead writes through
  `host.remote_chat.OnlineChat`, and an ACK-derived `gh-online-<msg_id>` (also
  for the adapter-owned lobby sticker send) finishes the one host-created
  outgoing row via `finish_outgoing`; it never sends or inserts a second line.
- Explicit attribution: the turn-tag terminal move calls
  `runtime.record_agent_line(sid, say, match_id=grant.match_id)` directly,
  because the reply tail is skipped after `event.stop()`.
- `runtime.record_agent_line(sid, text, *, match_id)` attempts to save one
  `role="agent"` row and broadcasts one `agent_message` WS frame to that match
  even if the save fails. It refuses an empty match id and any session other
  than `GAME_SID`; there is no sole-room fallback or global sid→match map.

### Screenshot tool delivery

`game_screenshot` freezes one public observation before rendering. Playwright is
loaded only on demand; a single-flight gate covers Chromium startup, capture,
and cleanup. The page receives only local static assets and the observation.
The tool awaits delivery via `ctx.send_message_chain(event.session, chain)`;
its string result contains no media or data URI. A subagent's permission
session is not a delivery route, so it cannot send screenshots to its parent.

The internal adapter's tool-only chain retains the triggering batch. The local
match sink archives and broadcasts one media-only line to that batch's match.
The lobby and live online-room sinks reuse the scoped online attachment path
and return its authority message ID as the delivery receipt. The stock reply
hook does not mirror the tool's chain. Terminal online room sessions have no
attachment relay; the tool reports that limitation rather than delivering to
a different session.

## Notices

```python
# host/notices.py
async def send_notice(plugin, sid: str, text: str, *, match_id: str = "") -> bool
```
Resolves the session and publishes a mentioned system notice. For the shared
game session with a `match_id`, the event is built by
`host/group_chat.build_notice_event` and carries `extra["match_id"]`, so the
reply it triggers is attributed to that match (see "Reply attribution").
Every other case calls
`ctx.publish_notice(session, MessageChain([Text(text)]), is_mentioned=True)`
unchanged. On the shared game session, the group router flushes the matching
buffer scope into the IM pipeline. Callers that know the match (`director`,
`talk`) pass `match_id`.

### Notice body contract (short public event + context pointer)

Every main-AI notice is a **short public event**: the trigger facts
(situation + acting identity) plus a pointer to the per-request
`gamehub_context` block ("盘面与规则见本轮 gamehub_context 注入块；若缺失，
先调用 `state_<match>` 查看局面再行动。"). Notices persist into session
history, so they never carry rules, boards, tag syntax, examples, threats or
speech guidance — all of that rides the ephemeral block (persist=False).

- Turn notices (`director.build_turn_notice`) follow one confirmed shape:
  chess ``[System: 对局通知 · N 手：<mover> 刚落子 <move>，现在轮到你
  （<agent>，执<label>）。盘面与规则见本轮 gamehub_context 注入块；若缺失，
  先调用 state_<match> 查看局面再行动。]`` (first move / auto-pass reuse the
  same clause shape); doudizhu ``[System: 对局通知 · 斗地主第<N>局：
  <situation>，现在轮到你（…）。局势与规则见本轮 gamehub_context 注入块；…]``
  where the situation is the most recent public move/pass with its actor and
  concrete card faces (the landlord-lead/re-lead facts stay, no action
  prompts). A delegated grant folds a short ``<agent> 代 <human>`` clause
  into the turn phrase — no seat definition and no second identity sentence;
  the full identity lives in the context requirements section. The granted
  seat stays the highest-priority viewer, so a delegated seat never reads as
  a sideline teammate.
- Retry notices (`build_nudge_notice`, `note_tag_rejected`): status only +
  pointer. Errors, the move, tag syntax and examples are recorded on the
  grant (`TurnGrant.last_rejection`) and rendered by the block's requirement
  section. Retries are bounded.
- Start/end stage notices (`build_stage_notice`): short event (title,
  seats, result) + pointer, **never an action authorization** at endgame.
  The event is recorded per `(session, match_id, version)` slot through
  `context.note_stage_event` before publishing — a flat bounded map with
  TTL eviction (no second state machine) — so the end-of-match context
  stays injectable even when the room has left the active set (no
  `active_rooms` dependency). On `GAME_SID` the stage events, board and grant
  of a request are filtered to the batch's match, so sibling matches never
  mix there. On external sessions several matches sharing one target are not
  isolated (see the known limitation under "Reply attribution"). Short-term
  retry state (`TurnGrant.last_rejection`, the misplaced
  tag marker) is grant-scoped: per match by construction, cleared on a
  successful submission, bounded by the grant retention/prune.
- Table talk / companion notices (`talk.py`): with the shipped-default
  template the notice is one short public event line + context pointer;
  board/plan/tone guidance rides the block. A user-customised
  `table_talk_prompt_template` (identity-compared with the shipped default)
  still renders as configured. Tier gates, cooldowns and dedup apply.

### Tag submission contract and explicit format rejections

The move travels as a `play_<match>` **root control tag**: same level as
`<msg>`, at the end of the reply, move as the tag **body**. Core
`parse_xml` silently no-ops a root play tag NESTED inside `<msg>` (it
invokes the tag handler as an in-message tag, producing no
`RootTagAction`) and parses an attribute-form tag (`<play move="pass"/>`)
into a RootTagAction with an empty body. The plugin closes both silent
paths without touching core:

- `PlayTurnTag.handle` records a fresh nested-tag attempt on the grant
  (`tag_misplaced`); `note_response` clears the marker at every new step so
  stale markers cannot misfire;
- `submit_play_from_actions` turns both cases (nested / empty body) into a
  bounded **format rejection** through `director.note_tag_rejected` (same
  budget as the text nudges) and records the specifics on
  `grant.last_rejection` for the context block;
- The first corrective retry relies on parse-level progress, not a substring
  in the reply. The stand-down signals are `note_tool_progress` reported by the
  submission path (with the arming instant captured at `note_response`
  time, so the race is deterministic) and the grant resolving on success.

## Invitation-only spectator listener

KiraAI Game Hub serves the spectator surface on a separate aiohttp listener.
The lobby and player controls use the host WebUI. The listener exposes no host
administration, control-token, move, delegation, host identity or new-game API.
These settings and defaults are for KiraAI Game Hub:

- `spectator_enabled`: defaults to true.
- `spectator_host`: defaults to `0.0.0.0`; use `127.0.0.1` behind a local proxy.
- `spectator_port`: `0` derives the host's `data/webui.json` port + 10000
  (normally 15267). Invalid/occupied ports disable the spectator service with an
  error log, without taking the game runtime down.
- `spectator_public_url`: optional public base URL for invite links. Its
  scheme and authority also configure an allowed Origin for a reverse proxy
  (see below). Empty uses the browser hostname and spectator port over HTTP
  (trusted LAN). Reload the plugin after changing listener settings.
- Origin check (CSRF boundary): requests carrying an `Origin` header must
  match this listener's `Host` **authority** (host:port) — `X-Forwarded-*`
  headers are never trusted. Behind a TLS-terminating proxy the browser sends
  an `https://` Origin while the listener is plain HTTP, so the direct `Host`
  check compares authority, not scheme. If the proxy rewrites `Host`, set
  `spectator_public_url` to allow the public Origin. For that configured
  authority, the scheme must also match, even if `Host` matches. Malformed or
  foreign origins receive 403.

The player uses **复制观战链接** (Copy spectator link) to obtain a per-match
random invitation. The invitation is carried in the fragment and removed from
the address bar on entry. `POST /spectator/join` exchanges `{match_id, token, name}` for
`{credential, name}` in the response's `data` and sets an HttpOnly visitor
cookie. Subsequent requests require both that cookie and the match-specific
credential: the browser uses `Authorization: Bearer <credential>` for REST
and `?access=<credential>` for WebSockets. The browser stores the credential
in match-specific session storage. No host login cookie, JWT or player seat
token is used for spectator authentication. Avoid logging query strings at
a WebSocket reverse proxy because they carry the spectator credential.

Under `/api/plugin/kira-plugin-gamehub` on the spectator listener,
`GET /matches/{match_id}` returns a seatless view, `GET /ui-config` returns
limited display settings, and `GET /chat` and `POST /chat` read or send chat.
The config and chat routes take `match_id` in the query; chat sends take
`{"text": "..."}` and require `page_chat_enabled`. WebSockets at
`/ws/plugin/kira-plugin-gamehub/matches/{match_id}/ws` stream match and chat
updates; moves and chat sends are not accepted over this socket.

The match-scoped visitor UID is derived from the visitor cookie using a
server-side HMAC. It stays server-side (including in stored chat rows) and is
not sent in join data, guest chat rows or browser chat frames. The server
projects chat rows per viewer:

| Surface | Chat history and `chat_message` WebSocket frames |
| --- | --- |
| Spectator listener (also the chat POST response) | No `uid`; `mine: true` only for a guest row authored by the authenticated visitor, otherwise `false`. |
| Authenticated host WebUI | Guest rows omit `uid` and have `mine: false`; non-guest rows keep their existing shape. |

The separate `agent_message` frame for host replies is unchanged. Display names
are not used to determine ownership.

Invitations and guest credentials are memory-only: they expire on match end or
plugin restart. Existing WS connections close on match end (at most one second
for an idle connection). Refreshing after a restart requires a newly copied
invitation. An individual guest credential also expires after 24 hours.

The priority-99 game group hook buffers guest messages without triggering a
host reply, even if the message contains a wake word or mention. Player lines
and trusted server notices flush only the buffer entries with their own match
scope, without applying a wake-word or reply-probability gate. Host tools and
capabilities still follow the host session's permissions.

Spectators read only their match's chat window, not the host's conversation
history. Matches share the underlying `gamehub:gm:room` host session, but the
trigger batch, current game context and window replies are scoped as described
under [reply attribution](#reply-attribution-and-the-match-chat-window).
Invitation links can be forwarded; they are not an account system.

## Persistence

```python
# host/store.py
class MatchStore:
    def __init__(self, data_dir: Path)      # <plugin_data>/gamehub.sqlite3
    async def init(self) -> None            # create_all + column migrations
    async def upsert(self, match, status=None) -> None  # snapshot row, last-write-wins
    async def load_active(self, limit: int = 200) -> list[Match]
    async def archive_stale(self, days: int) -> int
    async def close(self) -> None
```
KiraAI uses a plugin-private SQLAlchemy `DeclarativeBase` and SQLite database.
`gamehub_matches` stores one snapshot row per match, not an event stream.
`gamehub_chat_lines` is a separate, bounded read model for the match-page chat
window, not the host's message archive or the engine's `Match.chat`.

The shared `Match.to_dict()` / `Match.from_dict()` format is an internal
snapshot, not a public view. It includes state, seat tokens, and seat plans.
The runtime-only `Match.plan` is not serialized. KiraAI maps the snapshot to
its own SQL columns; it does not store or use `Match.group_session_id`, which
is an optional host extension in the shared format. `gamehub:gm:room` is
selected by the KiraAI integration, not by that field.

The shared reader validates snapshot structure and the rule state for known
games. It recognizes legacy resignation log entries and normalizes old
Doudizhu mode options on load. KiraAI skips unreadable match rows and checks
engine-derived status when restoring active matches, so a legacy `active`
row with terminal engine status does not resume. Public views are projected
separately; seat plans are visible only to the owning seat, and spectators
do not see private hands or seat tokens.

## Turn-scoped tools

KiraAI has no `ctx.session_tools`; grants are request-scoped:

- `tools_turn.py` (plugin root) defines the tag/tool pair whose `name` is
  `play_<match_id>` (root control tag, the move channel) / `state_<match_id>`
  (native read tool).
- `director.py::TurnDirector.tools_for(sid, match_id=None)` returns the tool
  instances that must be visible for the current request (empty when it is not
  the AI's turn). With `match_id` (GAME_SID) only that match's grant is
  considered, with no session fallback; without it the external session-wide
  behaviour applies, including the external multi-grant limitation above.
- `host/prompt.py::inject_into_request` computes the scope once per request and
  calls `req.tool_set.add(*tools)` and registers
  `PlayTurnTag` on the per-request `tag_set`; the host re-derives
  `request.tools` from `request.tool_set` afterwards, so the tools reach the model.
- Revocation means not adding them on the next request. The watchdog in
  `director.py` falls back to the rule bot if no legal move arrives; the
  default `turn_play_timeout_s` is 90 seconds.
- `BaseTool.execute(self, event, **args)` receives the `KiraMessageBatchEvent`
  first; return a string. To end the turn after a successful move, call
  `event.stop()` (FinalizeStage still saves memory).
- Tag rejections are bounded (`turn_text_retry_max`) and never silent: see
  "Tag submission contract and explicit format rejections" above.

## Rule-bot pacing

Rule-bot seats (`kind=bot`, the practice partner) never answer inside the same
request as the opponent's move. The engine's inline `autoplay` is disabled by the
room layer (`apply_match_action(..., autoplay_bots=False)`,
`create_match(autoplay_bots=False)`), and `room.GameRoom` schedules each bot move
as a delayed task (`_check_bot_locked` → `_spawn_bot_steps` → `_run_bot_step`),
so the move lands as a separate version bump + WS broadcast.

- Delay window: `bot_move_delay_min_ms` / `bot_move_delay_max_ms`
  (default 1000 / 2000 ms, random per move; an explicit `0 / 0` disables the
  pause, and `max < min` clamps to a fixed `min`).
- `game_agent`'s rule-bot fill (`ai_mode=bot`, LLM failure fallback) uses the same
  window through `_wait_bot_pace`, so a bot-only match is paced too.
- Both take the move from `engine.match.bot_move`, which keeps the level-based
  difficulty perturbation that `autoplay` used to apply.

## Prompt injection

`host/prompt.py` builds the per-request board block using `context.py` and
appends a `Prompt(name="gamehub_context", source="user", persist=False, content=...)`
to `req.user_prompt`, so the system-prompt cache prefix stays stable.

While a turn grant is live, the block additionally carries the **turn
requirement section** (`context._turn_requirements`) for the granted match:
authorization identity (grant seat first — 代打 when delegated), the granted
seat, `play_<match>` tag syntax (root level, end of reply, move as the tag
body, never an attribute), the move format with a legal **example**
(`context.example_move`, labelled format-only), feedback semantics (a
rejection produces one short notice; correct against the latest snapshot)
and the unified speech line. Doudizhu and UNO add the private-card boundary
(never reveal unplayed cards / private strategy in public speech).

UNO's `chat_context` is public-only for every viewer, including a player.
Callers must explicitly scope `describe`/`view` to an authorized seat to
include that seat's private cards or its available actions. A KiraAI action
notice may point to the match context, but its body uses only public facts.
The granted seat's private state rides the per-request `gamehub_context`
block instead (doudizhu's rule): while the grant is live for that session,
`context._context_snapshot` swaps the public snapshot for that seat's
`describe` (hand, pending draw, legal actions); the block is `persist=False`
and never enters stored history.

The requirement section survives every budget-degradation level of the
block (full payload → summary → minimal): the block may exceed its nominal
character budget by exactly that bounded section rather than lose identity,
format or feedback. `TurnGrant.last_rejection` adds the "上次提交未生效"
line until the next successful submission clears it. The unified speech
line is carried verbatim (`context.SPEECH_LINE`, ending at
"不要复述你的落子计划") with the media sentence (`SPEECH_MEDIA_LINE`)
appended after it.

## Game agent

`host/llm.py` adapts the KiraAI provider to the `run_replyer_stream` event
contract consumed by `game_agent.py`:

- Builds an `LLMRequest` with schema-only tools; the game agent interprets
  the returned `play` tool call rather than executing a host chat tool.
- Resolves configured `provider:model_id` entries through `ctx.get_llm_client`
  for ordered failover. An empty list uses `ctx.get_default_llm_client()`.
- The game agent requests streaming through `client.chat_stream`. If that
  fails before any event is emitted, the adapter retries that model through
  `client.chat`. It does not replay a partially emitted provider response.
- `game_agent.py` owns decision rounds, timeout, concurrency and rule-bot
  fallback.

## Identity split (KiraAI)

Two identities coexist and must not be conflated:

- **Host agent** (e.g. Seki) — plays `driver=turn` seats and speaks the table
  talk. Its display name comes from the active persona
  (`ctx.persona_mgr.get_active_persona()`), exposed as `plugin.host_agent_name`
  and `ui_config.host_agent_name`.
- **`game_agent`** (default `nori`) — plays `driver=agent` seats with its own
  LLM loop; configured by `agent_name` / `agent_persona` / `ai_models`.

Consequences: turn notices and talk prompts self-reference the host agent;
`game_agent` prompts use the plugin persona; seat names follow the driver
(`turn` → host name, `agent` → `agent_name`, `bot` → `practice_name`).

## i18n

- Menus, manifest and the whole config schema are bilingual (zh + en).
- The lobby and match pages are primarily Chinese. Known REST/WS error codes
  and spectator join prompts are localized using `localStorage["language"]`.

## WebUI contract

- Page: `main.py` registers `@register.page("/hub", ...)` →
  `PluginPage.from_folder("./web")`. The host serves it at
  `/page/plugin/kira-plugin-gamehub/hub/` (StaticFiles, `html=True`).
- REST: `main.py` registers thin `@register.api` wrappers that delegate to
  `host/web.py::GamehubApi` for most routes. JSON API responses use
  `{"ok": bool, "data": ..., "error": str}`; `ApiError` supplies the HTTP status
  and error `code`. The avatar GETs return image files or HTTP 404.
  Routes: `/ping`, `/page-session`, `/identity` (GET/POST), `/ui-config`,
  `/notice-test`, `/games`, `/matches` (POST), `/matches/{id}` (GET),
  `/matches/{id}/control`, `/matches/{id}/actions` (POST),
  `/matches/{id}/invite` (POST, needs the spectator listener),
  `/chat` (GET/POST), `/matches/{id}/mode` (GET/POST),
  `/matches/{id}/delegation` (POST), `/agent-avatar` (GET/POST),
  `/host-avatar` (GET), `/online/chat/history` (GET),
  `/online/chat/media/{kind}/{media_id}` (GET).
- WS: `@register.ws("/matches/{match_id}/ws")` → `host/web.py::serve_ws`;
  `@register.ws("/online/chat/ws")` → `host/online_chat_ws.py`. The host calls
  the handler with the socket only, so the match id is read from
  `ws.path_params`, the seat token from `?t=`, and the chat cursor from
  `?epoch=&offset=`; the host JWT is read by the host's own
  `require_ws_auth` dependency (`?token=` or `Authorization`).
- Auth: the front end reads the host JWT from `localStorage["jwt_token"]`.
  It sends `Authorization: Bearer <jwt>` for REST and `?token=` for WebSocket
  connections. Host HTTP auth also accepts the `kira_token` cookie for
  requests without a bearer header, including avatar images. The host WS
  dependency does not use that cookie.

### UNO presets and wire format

Web creation uses `{"kind":"uno","players":3,"mode_options":{"preset":"trio"}}`.
Chat creation uses `game_new` with `kind="uno"`, `players`, and `preset`.
The server derives seat assignments; seat 0 is the only human. With no
count or preset, the default is two seats (`duel_turn`, or `duel_bot` in bot
mode). UNO does not use chess assistance levels or Doudizhu lineups.

| Preset | Seats | Seat drivers in order |
|---|---:|---|
| `duel_turn` | 2 | `human, turn` |
| `duel_bot` | 2 | `human, bot` |
| `duel_agent` | 2 | `human, agent` |
| `trio` | 3 | `human, turn, agent` |
| `four` | 4 | `human, turn, agent, bot` |

The match action uses `{"type":"move","move":"play WD4 B"}`. Canonical move
strings are `play R5` (number), `play RS` / `play RR` / `play RD2` (action),
`play W R` / `play WD4 B` (Wild with `R/Y/G/B` color), `draw`, `end`
(keep a playable drawn card), and `challenge` / `pass` (respond to +4).

`match.view` exposes `phase` (`play/challenge/over`), `players`, `current`,
`direction`, `top`, `discardTop`, `counts`, `challenge`, `pendingDraw`,
`winner`, and `lastMove` publicly. `top` and recent discards carry
`{card,color}` with the effective color; `counts` includes an unresolved
draw. `challenge` is `null` or `{by,of,card,prevColor}`; `pendingDraw` is
reserved and always `0`. An authorized seat gets its `hand`, its own
pending `drawn` (`{seat,card}` or `null`), and `legal` on its turn. Without
a seat, `hand=[]`, `drawn=null`, `legal=[]`, `myTurn=false`, and `you=null`.
No view carries the draw pile, seed/RNG, or another seat's private cards
or legal moves.

The only canonical action history is the outer `Match.log`: `match.log`
entries are `{seat,move,t}` with a zero-based seat, canonical action string,
and timestamp. `draw` never includes the drawn card; UNO does not attach
Doudizhu-style `cards`. `lastMove` is a public text summary, not a second
log. UNO uses the existing KiraAI host/agent display names and no Nori
artwork. See [UNO rules and sources](../engine/games/uno/README.md).

## Game agent avatar

`host/avatar.py` resolves the plugin-owned game agent avatar and the host
persona image separately:

- Game agent default: the bundled `web/assets/agent-avatar.png`;
- override: an upload stored at `<plugin_data>/agent_avatar.<ext>`, served by
  `GET /api/plugin/kira-plugin-gamehub/agent-avatar`;
- `POST /agent-avatar` takes `{"data": "data:image/png;base64,..."}` to upload
  or `{"reset": true}` to fall back to the bundled default.
- `GET /host-avatar` serves the active KiraAI persona's selfie reference if
  available; otherwise the player page uses a name initial for that seat.

## Naming

- Match ids: new KiraAI matches use 16-character hexadecimal ids generated by
  `RoomManager`.
- Tool names: `play_<match_id>`, `state_<match_id>`, plus global
  `game_list` / `game_new` / `game_state` / `game_resign`.
- Table-talk tiers: `judge` = local key-event rules only,
  `moves` = every move with cooldown, `key` = every N moves + start/end,
  `off` = silent.
