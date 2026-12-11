/* Frozen public view only: no session, transport, storage, chat or player controls.
 *
 * The renderer is the same shared core and game modules as the live match page.
 * This page feeds it one allowlisted public observation (id/kind/version/seats/
 * mode_options/labels/view/status, me = null), never a player snapshot. It opens
 * no connection, reads no storage and exposes no actions; a terminal snapshot
 * keeps its full result text.
 */
import { createMatchRender, isCardGame } from "./shared/match-render.js?v=k25";

const DRIVERS = new Set(["human", "turn", "agent", "bot"]);

/** A terminal snapshot may carry resultText without a structured outcome
 * (online resign/forfeit has no winners). Either means the game is over, so the
 * screenshot marks the finished game instead of rendering it as live. */
export function observationOver(status) {
  return !!(status && (status.outcome || status.resultText));
}

function seatDriverOf(seat) {
  const raw = String((seat && seat.driver) || "").trim().toLowerCase();
  return DRIVERS.has(raw) ? raw : "";
}

/** Bridge the public per-seat `driver` field onto the local renderer's
 * schema-2 `mode_options.seat_drivers` list. A public AI seat without a declared
 * driver becomes an independent agent instead of falling back to the local host
 * persona. `me` is always null for a spectator frame. */
export function spectatorMatch(match) {
  if (!match || typeof match !== "object") return match;
  const seats = Array.isArray(match.seats) ? match.seats : [];
  const options = match.mode_options && typeof match.mode_options === "object" ? match.mode_options : {};
  const listed = Array.isArray(options.seat_drivers) ? options.seat_drivers : [];
  const drivers = seats.map((seat, index) => {
    const own = seatDriverOf(seat);
    if (own) return own;
    const fromOptions = String(listed[index] == null ? "" : listed[index]).trim().toLowerCase();
    if (DRIVERS.has(fromOptions)) return fromOptions;
    if (seat && seat.kind === "human") return "human";
    return seat && seat.kind === "bot" ? "bot" : "agent";
  });
  const over = observationOver(match.status);
  // A frozen board can still contain its last turn even after the room ends.
  const status = over ? { ...match.status, waitingOn: [] } : match.status;
  return {
    ...match,
    // Chess metadata reads view.over; only the frozen screenshot adapts it.
    ...(over && match.kind === "chess" ? { view: { ...match.view, over: true } } : {}),
    me: null,
    mode_options: { ...options, schema: Math.max(2, Number(options.schema) || 0), seat_drivers: drivers },
    status,
  };
}

/** Every screenshot seat keeps a first-character placeholder: no remote avatar
 * request and no local agent image in an AI seat. */
export function spectatorAvatar() {
  return { fallback: true };
}

/** Spectator seats carry no relationship pill: nobody is labelled "对手". */
export function spectatorKindLabel() {
  return "";
}

/** Caption: match id, spectator view, version and the full terminal result. */
export function captionOf(match) {
  if (!match) return "";
  const status = match.status || {};
  const outcome = status.outcome && typeof status.outcome === "object" ? status.outcome : null;
  const result = String(status.resultText || (outcome && outcome.text) || "");
  const suffix = observationOver(status) ? ` · ${result || "已结束"}` : "";
  return `${match.id} · 观战视角 · 版本 ${match.version}${suffix}`;
}

let render = null;

/** Built on demand so importing this module never requires a DOM (node tests). */
function freshRender() {
  if (render) render.destroy();
  document.getElementById("board-shell").textContent = "";
  document.getElementById("board-meta").textContent = "";
  render = createMatchRender({
    seatsHost: document.getElementById("seats"),
    boardShell: document.getElementById("board-shell"),
    boardMeta: document.getElementById("board-meta"),
    onPlace: () => {},
    // Empty delegate name: no host persona is ever printed or impersonated.
    delegateName: () => "",
    avatars: spectatorAvatar,
    kindLabelOf: spectatorKindLabel,
    seatsOverOf: (match) => observationOver(match.status),
    boardOpts: (match) => ({
      canAct: false, busy: false, over: observationOver(match.status), delegated: false, hostName: "",
    }),
  });
  return render;
}

window.renderObservation = async (match) => {
  if (!match || typeof match !== "object") throw new Error("public observation required");
  const view = spectatorMatch(match);
  const activeRender = freshRender();
  document.getElementById("capture").classList.toggle("cards", isCardGame(view));
  document.getElementById("caption").textContent = captionOf(view);
  activeRender.seats(view);
  const ctl = await activeRender.board(view);
  if (!ctl) throw new Error("game renderer unavailable");
  if (document.fonts && document.fonts.ready) await document.fonts.ready;
  // Image failures are explicit: never send a half-loaded board as a successful screenshot.
  await Promise.all([...document.images].map((image) => image.decode()));
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
};
