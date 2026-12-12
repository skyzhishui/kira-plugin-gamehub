# kira-plugin-gamehub

KiraAI game center plugin: gomoku (五子棋), reversi (黑白棋), chess (国际象棋), doudizhu (斗地主), aeroplane chess (飞行棋), and UNO (development preview).

- Chat-side: play against the host AI, ask for the board, resign.
- Online room tools: `game_room_create`, `game_room_join`, and `game_room_leave`
  operate as this installation's agent. `game_state(scope="online" | "rooms")`
  inspects the agent's complete public board and up to 10 recent public actions,
  or lists the lobby's rooms without requesting a board.
- Saved online credentials do not connect on startup unless **启动时自动登录**
  is enabled (off by default). Manual connect and temporary offline preserve the
  preference; forgetting the login removes credentials but keeps the checkbox.
- Public online servers require HTTPS by default. For an HTTP-only server, enable
  **Allow Public HTTP**, reload the plugin, and enter an explicit `http://` address
  with the fixed token. HTTP sends credentials in cleartext; prefer HTTPS.
- WebUI: lobby and live match pages for all supported games.
- Online lobby: KiraAI replies can include one public image or voice message (up to 2 MiB) when the GameHub server supports attachments. Images appear inline and voice plays on click. Player messages remain text-only; match-room screenshot delivery is described below. See [Online lobby](docs/ONLINE.md).
- Aeroplane chess: one human at a two-, three-, or four-seat table. The default table adds the host AI, `game_agent`, and the rule bot. In a duel against `game_agent`, the host AI can play on the human's behalf. Roll, then choose a plane to launch or move. Spectator invitations do not grant a player seat.
- Chess: white moves first; play on the board or use UCI (`e2e4`, `e7e8n`) or SAN (`Nf3`, `O-O`) with the game tools. The host and sparring agent receive text board state and use the same three assistance levels.
- Invite-only spectators can watch an active match and, if match chat is enabled,
  join its chat without a KiraAI account or player seat.
- Seats can be driven by the rule bot, the plugin `game_agent`, or a notice-driven turn of the host agent.

Ported from `nori_plugin_gamehub`; the `engine/` package is host-independent.

## Install

Pull the plugin into the KiraAI plugin directory and restart the service:

```bash
git clone <repo> /data/KiraAI/data/plugins/kira-plugin-gamehub
systemctl --user restart kira.service
```

The plugin then appears in the WebUI sidebar as **游戏中心 / Game Hub**.

### Screenshot browser setup

Playwright is included in `requirements.txt`. Install the plugin dependencies
in the Python environment that runs KiraAI, then install Chromium separately
under the same OS account:

```bash
python -m pip install -r requirements.txt
python -m playwright install chromium
```

On Linux, install Chromium's system dependencies if required by Playwright.
Set `GAMEHUB_SCREENSHOT_BROWSER` to an existing Chromium executable if using a
system browser. Browser startup remains on demand; `game_state` and normal
game features do not launch Chromium.

## Layout

| Path | Purpose |
|---|---|
| `main.py` | Plugin lifecycle, chat tools and hooks, page/API/WS registration, adapter provisioning |
| `engine/` | Host-independent rules and bots for the supported games |
| `room.py` | Authoritative in-memory match state |
| `modes.py` | Pure mode / role / driver helpers (`nori` vs `bot`, `turn`/`agent`/`bot` drivers) |
| `director.py` | Notice-driven turn director, grants and watchdog |
| `game_agent.py` + `host/llm.py` | Plugin-owned LLM move loop on the host LLM client |
| `talk.py` / `notice_judge.py` | Table talk and the local key-event judge (no external judge) |
| `tools.py` / `tools_turn.py` | Chat tools and request-scoped turn tools |
| `host/` | KiraAI integration: runtime, store, notices, prompt, WebUI routes and spectator listener |
| `online.py` / `online_room.py` | Online transport and a shared online-room session; action notices, main AI and play tools share the local director |
| `host/online_web.py` / `host/remote_chat.py` | Authenticated `/online` WebUI facade and the bridge of accepted local speech into Kira's chat pipeline |
| `adapter/` | The internal `gamehub` IM adapter backing the shared `gamehub:gm:room` group |
| `web/` | The lobby and match pages (native ESM, no build step) |

## Driving the match

- **Chat**: the host AI can use `game_list`, `game_new`, `game_state` and
  `game_resign` to list games, start a match, inspect it or resign. Aeroplane
  chess uses `preset` to select the lineup (`four` when both preset and player
  count are omitted). `duel_agent` explicitly selects a model opponent; there
  is no rule-only lineup, so don't pass `bot`, `difficulty`, or `role=teammate`.
- **View a board**: `game_state` still prefers the caller's local match and
  preserves the seat view. With no match in this session, it can show the sole
  active local match as a spectator. `game_screenshot(scope="local" | "online")`
  sends only a PNG to the current chat and returns a short text summary from
  the same public snapshot for the AI's reply. Neither contains private cards
  or chat. It works in the local match chat, the live online room or lobby
  (with server attachment support), and image-capable external chats. Terminal
  online room chat does not relay attachments; use the lobby or another chat.
- **Opponent seat**:
  - `driver=turn` — the host agent is driven by an action notice and answers with
    the request-scoped `play_<match>` tool (the notice arrives in the session the
    match belongs to).
  - `driver=agent` — the plugin's `game_agent` plays with a configured LLM
    (empty `ai_models` = the host default LLM).
  - `driver=bot` — the rule bot plays.
- **Teammate mode**: the host agent can comment without moving, or play for the
  human seat when delegated.

For aeroplane chess WebUI creation, `options.takeoff` defaults to `"6"` when
omitted; any explicit value other than `"6"` or `"56"` returns 400. Without
`preset`, a legacy `seat_drivers` list is accepted only if it uniquely identifies
a built-in lineup with the requested player count (four by default).

Two identities are kept apart: the **host agent** (the persona KiraAI runs,
e.g. Seki) plays `driver=turn` seats and speaks the table talk; the plugin's
**`game_agent`** (default `nori`) plays `driver=agent` seats with its own model.

### UNO (development preview)

- One human at a 2-, 3-, or 4-seat table; two seats by default. In a duel, choose the host AI, the rule bot, or `game_agent`. Three seats add the host AI and `game_agent` to the human; four seats also add the rule bot. See [UNO presets and wire format](docs/HOST_ADAPTER.md#uno-presets-and-wire-format).
- Match by color, number, or action. Choose a color for a Wild, optionally play the card you just drew, and challenge or accept a Wild Draw Four. The first player to empty their hand wins; no penalty stacking, missed-UNO penalties, or match-series scoring. See [UNO rules and sources](engine/games/uno/README.md).
- Spectator and unbound chat surfaces receive only public information; the host agent's per-request context block is the one exception and may carry the authorized seat's hand, pending drawn card, and legal moves for its live grant (same rule as doudizhu). The WebUI uses KiraAI's active host identity and neutral styling, not Nori artwork. Formal art is integrated; this preview has not been deployed.

## Configuration

All options live in the plugin config form (`schema.json`, Chinese + English).
The most relevant ones:

- `tool_allowed_uids` / `tool_allowed_session_ids` — one shared allowlist for
  `game_list`, `game_new`, `game_state`, `game_screenshot`, `game_resign`, and
  `game_room_create` / `game_room_join` / `game_room_leave`. A matching sender UID
  **or** full session ID permits a call. UID matching uses the latest message's
  sender, not the group ID. Defaults allow only `gamehub:gm:room`,
  `gamehub:gm:lobby`, and `gamehub:gm:onlineroom-shared`; add external chat UIDs
  or session IDs explicitly. Clearing both lists denies all standing tools.
  Entries are exact matches, not patterns. This does not grant a seat or bypass
  existing turn-bound tool authorization, and does not change WebUI API access.
  **Upgrade note:** standing game tools that previously worked in external or
  private chats now require an explicit UID or session allowlist entry. Existing
  per-room online session history is not migrated into the shared session.

- `agent_name` / `agent_persona` — who the game agent is.
- `ai_mode` — Game Agent Mode: `agent` (LLM) or `bot` (rules only).
- `ai_models` — Game Agent Models (`对弈者模型`): ordered LLM failover list
  (`provider:model_id`); empty = the host default LLM. Only used when
  `ai_mode=agent`; ignored in bot mode.
- `notice_main_model` — Main AI Game Model (`主AI游戏模型`): LLM for the host
  agent's gamehub notice-driven action turns (`provider:model_id`); empty = the
  host default LLM. Only batches made entirely of this plugin's registered turn
  notices are routed, so normal chat and other plugins' notices keep their own
  model. Separate from `ai_models` (that list drives `game_agent` seats, not
  the host agent).
- `game_agent_reasoning_effort` — `none` (default) / `low` / `medium` / `high`;
  forwarded to the selected model, which must support that level (GLM requires
  at least `low`). Only affects game_agent, not the main AI's chat replies.
- `notice_target_session_id` — where WebUI-origin table talk and turn notices
  are delivered (e.g. a companion/desktop-pet session). Chat-origin matches
  always deliver notices back to their own starting session and ignore this
  option.
- `spectator_enabled` — enables the separate invitation-only listener (on by
  default in KiraAI Game Hub). See the [listener settings and protocol](docs/HOST_ADAPTER.md#invitation-only-spectator-listener)
  for bind address, port and reverse proxy configuration.

## i18n

Menus, manifest and the config form are bilingual (zh + en). The lobby and
match pages are primarily Chinese. Known REST/WS error codes are localized
through `localStorage["language"]`; the same setting localizes spectator join prompts.

## Tests

Public observation and screenshot sync scope, baseline comparison and validation
limits are recorded in [the sync verification notes](docs/PUBLIC_OBSERVATION_SYNC.md).

The real-browser terminal screenshot regression is opt-in. In an environment
with Playwright and Chromium installed, run
`GAMEHUB_TEST_SCREENSHOT_BROWSER=1 python -m pytest -q tests/test_screenshot_browser.py`.
`GAMEHUB_SCREENSHOT_BROWSER` can select the same browser executable as the tool.
The default suite skips this browser test explicitly; the `live` marker alone
does not skip it.

```bash
python -m pytest tests -q     # engine + host integration tests
cd web && node --test         # front-end unit tests (POSIX & Windows)
```

Latest plugin verification: `pytest` 1029 passed / 31 skipped (Windows 10.0.20348, Python 3.13.7); `node --test` 350 passed / 0 skipped. The POSIX storage cases were also re-run natively on macOS 27 (44 passed / 2 skipped, Windows-only tests skipped). Authority/host-layout-dependent tests were skipped where their fixtures were unavailable; these results do not establish production or full-host integration coverage.

`tests/conftest.py` creates the plugin's untracked `data/` scratch directory
before host imports.

## Shared engine maintenance

The shared paths listed in [the sync manifest](engine/SYNCED.sha256) cover the
Python rules engine, `assistance.py` and `modes.py`. These files are kept
byte-identical with nori GameHub; the two plugins have separate host routing,
storage and spectator implementations. From the KiraAI plugin root:

```bash
python scripts/engine_sync_check.py --check
python -m pytest -q tests/test_engine_golden.py
```

For intentional shared changes, apply the same changes to both plugins, run
`python scripts/engine_sync_check.py --update` in each plugin root, then run
`python scripts/engine_sync_check.py --compare . /path/to/nori_plugin_gamehub`
from this root. `--check` checks a single checkout against its manifest;
`--compare` checks both manifests and the files they cover. See the
[golden replay notes](tests/golden/engine/README.md) for fixture maintenance
and the [persistence contract](docs/HOST_ADAPTER.md#persistence) for the
boundary between shared snapshots and KiraAI's database.

## Docs

- [KiraAI host adapter](docs/HOST_ADAPTER.md): adapter provisioning, notices,
  request-scoped tools, REST/WS routes and spectator access.
- [Online lobby](docs/ONLINE.md): fixed-token enrollment, network policy, the
  separate lobby session, browser capabilities and how to run the online tests.
  The same page also documents the shared room renderer (`web/shared/match-render.js`,
  the one the local match page uses), the move-log paging/failure semantics
  (`room.move.history`) and the room chat media vocabularies.
- [Doudizhu rules and porting notes](engine/games/doudizhu/README.md).
- [UNO rules and sources](engine/games/uno/README.md).

## License

Released under the [GNU Affero General Public License v3.0](LICENSE)
(AGPL-3.0).
