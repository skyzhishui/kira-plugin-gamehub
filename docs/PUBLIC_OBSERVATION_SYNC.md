# Public observation and screenshot sync

## Scope

Port the public observation and screenshot capabilities from Nori GameHub
`40ca6b7` to the KiraAI plugin, based on Gitea `main` `e95139d`.
GitHub had no newer commits when the branch was created. Previously approved
Gitea-only storage fixes are retained; no host files or shared engine files change.

- Online static state includes the full public position and up to ten recent
  public actions, fenced to the snapshot version. Screenshot queries do not fetch actions.
- Existing seated local state, private hands, guidance and authorized action turns
  retain their original paths. Cross-session fallback observes only a unique active match.
- Result wording consumes the authority's `winners` and optional `reason`, not
  a nonexistent wire `outcome.text`. Unknown winners never become a derived victor.
- The screenshot uses one frozen public observation for image and text summary.
  PNG delivery stays in the tool call; the summary is returned as tool text.
- Native GameHub sessions use existing media paths through the adapter sink;
  terminal online chat cannot send attachments and reports failure without rerouting.
  Ordinary platform sessions use the public host send API and its normal history archive.
- Playwright is declared in requirements and loaded on demand. No new background queue, permissions,
  filesystem hardening, image size policy or host API is introduced.

## Verification

Same Python environment and host working tree were used for the baseline and branch.
The host working tree contains pre-existing user changes and was not modified.

| Check | Baseline | Branch |
| --- | --- | --- |
| Plugin Python suite | 1185 passed / 22 skipped | 1310 passed / 17 skipped |
| Frontend suite | 404 passed | 410 passed |
| Shared manifest comparison | 29 files match | 29 files match |
| Real Chromium renders | — | Six games, live and final, plus one online snapshot: 13 PNGs |

Browser checks found no page errors, external resource requests, seat avatar image
requests or opponent relationship pills. Terminal captions retain full result text.
Main review visually checked online gomoku and terminal aeroplane images.

Host delivery tests exercise the real public context/router/delivery/history/adapter
chain with database and authority boundaries isolated. They verify original batch
attribution, actual PNG archival, one native record/broadcast, one online media send,
failure receipts and no second mirror. Rendering cancellation and shutdown are covered.

### Existing-path cost

For 100 warmed ordinary text replies, both plugin versions produced 100 INSERTs,
100 DELETEs, 200 transaction starts, 200 commits, zero rollbacks and zero actual
media archives at the plugin SQLite boundary. Adapter-only sends produced zero
plugin SQL/transactions. Two alternating runs measured baseline 78.62/75.18 ms
and branch 76.33/75.82 ms. Host history database counts were not included.

Playing `OnlineRoom.update` medians were 22.2027 and 22.2057 microseconds with
overlapping measurement ranges: no slowdown beyond measured noise was established.
Natural terminal result wording adds derivation work outside the per-move path;
known reasons and missing winners skip that derivation.

The 12 new Python files pass targeted lint and formatting checks with Ruff
0.16.10 and the host's `ruff.toml`. A reviewer using Ruff 0.8.6 reported different
import/union rules; that older version is not the verified lint environment.
Whole-repository lint and formatting are not clean on the baseline; unrelated
cleanup is intentionally excluded.

## Limits

No production authority, external IM delivery or production latency was tested.
Browser evidence uses the installed local Chrome. Dependency and separate browser
installation are documented, not performed for the running bot. This work is not deployed.

## Multi-agent review follow-up

Three independent reviewers checked public observations/results, native host
delivery, and screenshot rendering. Verified fixes:

- A failed optional move-history request no longer discards the public board.
  Text distinguishes unavailable history from a successful empty history;
  cancellation still propagates and a room change still discards the old observation.
- Result-text-only terminal screenshots suppress active/thinking seat markers
  through an opt-in seat-rendering signal. Live-page defaults are unchanged;
  no synthetic winner list or draw is introduced.

The terminal DOM regression now has a repository-owned, explicitly opt-in
Playwright test (see README). Default Python checks: 1315 passed / 18 skipped;
the opt-in browser regression was separately executed and passed. Frontend:
411 passed. The existing 13-image browser check also passed with no page errors.
The 29 shared files remain unchanged. Targeted changed/new Python lint and
formatting checks pass with Ruff 0.16.10.

Review suggestions are not automatically requirements. Cross-scope image sharing
remains allowed: scope selects the public image, while the original session/batch
selects the destination; image and summary identify the actual source match.
Malformed timestamp examples cannot pass the real snapshot loader. No evidence
of a supported legacy card-ID format was found, so no extra log sanitizer was
retained. A regression assertion separately locks hidden bottom cards before
landlord selection. Existing text delivery, storage and transaction paths were
not changed by these fixes; no new retry, background task or security policy was added.

## GitHub PR #17 bot review follow-up

The subsequent review supplied concrete loader/transport paths for invalid card
IDs (rather than evidence of an alternative supported card format). Optional
history now projects rows independently: invalid card fields are dropped, valid
actions retain their order, and strict board validation is unchanged.

- Online seat allocation is bounded by the game's declared player capacity.
- Agent history reads no longer hold the write-command gate. Connection and
  room checks remain; the role and room binding are rechecked after the read.
- Explicit local match selection returns the full public observation to an
  unseated caller, while seated callers keep their private view.
- Screenshot window delivery reports success only after persistence or an actual
  subscriber send. Screenshot subscribers have a two-second per-send timeout;
  timed-out sockets are removed and later subscribers are still attempted.
  Existing non-screenshot sends retain their previous timeout policy.
- Driver startup is shielded from capture cancellation, retaining ownership
  until the resulting driver can be stopped. Cleanup waits remain bounded; a
  late startup retains a tracked cleanup task, not an image-delivery queue.
- Terminal chess screenshots adapt only the frozen view's `over` flag so the
  board metadata no longer says a player is to move. No winner/draw is invented,
  and the shared game files and live-page defaults remain unchanged.

Validation for this follow-up: default backend suite 1334 passed / 18 skipped;
frontend 412 passed; the opt-in Chrome test passed, including live and resigned
chess metadata. The 29 shared hashes still match. Whole-repository Ruff checks
retain the pre-existing 78 lint findings and 58 formatting candidates; no new
lint findings were introduced in changed files. No production service, external
IM, or deployment was exercised.

The next bot pass identified a recovery gap: removing a timed-out subscriber
alone leaves its heartbeat connection healthy but silently without chat updates.
Timeout handling now attempts a one-second bounded close with retryable code
1013, so the existing client reconnects and backfills. Both successful and
stalled close paths are covered; later subscribers still receive the frame.
