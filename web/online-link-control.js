/* online-link-control.js — request control for saved-credential link actions.
 *
 * Scope: the startup auto-login preference, the plain-HTTP switch, manual
 * connect / temporary offline, plus the two-step click confirmation the sandboxed
 * plugin iframe needs (window.confirm is blocked there). The page keeps its
 * single state object; this module only mutates the in-flight markers and error
 * string it is handed. The endpoints are fixed to return the full `/online`
 * state, so success adopts that reply and never forces a local value (which
 * would fake a successful save).
 *
 * Dependencies are injected (state / API / render / poll) instead of imported
 * from online-hub.js, so the page keeps one copy of its state and the request
 * lifecycle stays testable without a framework.
 */

import { resolveState } from "./shared/online-core.js?v=k46";

/**
 * Two-step click confirmation for destructive actions.
 *
 * `window.confirm` is blocked inside the plugin's sandboxed iframe (the host
 * page omits `allow-modals`) and silently returns false, which made buttons
 * like 忘记登录 look dead. The first click arms the control and the second one
 * inside the window runs the action; nothing depends on a browser dialog.
 *
 * The armed flag lives on the caller's state object (for the hub that is
 * `ONLINE.forgetArmed`) so a re-render can read it back, and `onChange` is the
 * only place that repaints.
 *
 * @param {{
 *   state: object,
 *   key?: string,
 *   timeout?: number,
 *   onChange?: (armed: boolean) => void,
 *   onConfirm?: () => void,
 *   setTimer?: (fn: () => void, ms: number) => any,
 *   clearTimer?: (id: any) => void,
 * }} [options]
 */
export function createArmConfirm({
  state,
  key = "armed",
  timeout = 4000,
  onChange = () => {},
  onConfirm = () => {},
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
} = {}) {
  if (!state || typeof state !== "object" || typeof key !== "string" || !key) {
    throw new TypeError("arm confirm needs a state object and a key");
  }

  let timer = null;
  const clear = () => {
    if (timer != null) {
      clearTimer(timer);
      timer = null;
    }
  };
  const set = (armed) => {
    if (state[key] === armed) return;
    state[key] = armed;
    onChange(armed);
  };

  const disarm = () => {
    clear();
    set(false);
  };

  const arm = () => {
    clear();
    set(true);
    timer = setTimer(() => {
      timer = null;
      set(false);
    }, timeout);
  };

  return {
    arm,
    disarm,
    /** @returns {boolean} true when this click confirmed the action. */
    click() {
      if (state[key] !== true) {
        arm();
        return false;
      }
      disarm();
      onConfirm();
      return true;
    },
  };
}

/**
 * @param {{
 *   state: object,
 *   api: (path: string, opts?: object) => Promise<any>,
 *   acceptState: (reply: any) => any,
 *   render: () => void,
 *   schedulePoll: () => void,
 *   toast: (message: string, kind?: string) => void,
 *   errorText: (err: any) => string,
 *   setLinkError: (message: string) => void,
 *   showOnlineTab: () => void,
 *   revalidateUrl?: () => void,
 *   disarmForget?: () => void,
 * }} deps
 */
export function createOnlineLinkControl({
  state,
  api,
  acceptState,
  render,
  schedulePoll,
  toast,
  errorText,
  setLinkError,
  showOnlineTab,
  revalidateUrl,
  disarmForget,
} = {}) {
  if (!state || typeof api !== "function" || typeof acceptState !== "function") {
    throw new TypeError("online link control needs state, api and acceptState");
  }

  /** Every full-state action (manual connect / temporary offline / forget-login /
   *  first login) adopts a whole /online snapshot. They must run one at a time,
   *  otherwise two replies can land out of order and resurrect a stale state. */
  const linkActionInFlight = () => state.linkAction || state.busy || state.prefBusy;

  /** Any other link or preference action cancels a pending 忘记登录 confirmation:
   *  an armed destructive button must never fire after the user moved on. */
  const cancelForget = () => {
    if (typeof disarmForget === "function") disarmForget();
  };

  /** Save the startup preference; roll the checkbox back only when the snapshot
   *  it optimistically mutated is still the live one. */
  async function saveAutoLogin(enabled) {
    const data = state.data;
    if (!data || !data.writable || linkActionInFlight()) return;
    cancelForget();
    const wanted = enabled === true;
    const previous = data.autoLogin === true;
    // Optimistically reflect the click while the request is in flight; the
    // catch below restores the server-known value if the write fails.
    data.autoLogin = wanted;
    state.prefBusy = true;
    setLinkError("");
    render();
    try {
      const reply = await api("/online/preferences", {
        method: "POST",
        body: { auto_login: wanted },
      });
      // Fixed contract: the write returns the full state. Adopt it as-is so an
      // unconfirmed value is never reported as saved.
      acceptState(reply);
      state.state = resolveState(state.data, state.state);
      toast(state.data.autoLogin === true
        ? "下次启动游戏中心服务时会自动登录"
        : "下次启动游戏中心服务时不会自动登录", "ok");
    } catch (err) {
      // Only restore the snapshot we mutated. A poll that adopted newer state
      // during the flight already carries the server-known value; writing the
      // stale `previous` onto it would fake a rollback of data we never touched.
      if (state.data === data) data.autoLogin = previous;
      setLinkError(errorText(err));
    } finally {
      state.prefBusy = false;
      render();
      schedulePoll();
    }
  }

  /** Allow plain HTTP for the lobby address: same lifecycle as the startup
   *  preference, because the endpoint returns the full state for both. */
  async function saveAllowHttp(enabled) {
    const data = state.data;
    if (!data || !data.writable || linkActionInFlight()) return;
    // Forced by the host plugin config: there is nothing to turn off here.
    if (data.allowHttpLocked === true) {
      // Repaint from state in case the change event fired on a locked box anyway.
      render();
      return;
    }
    cancelForget();
    const wanted = enabled === true;
    const previous = data.allowHttp === true;
    // Optimistically reflect the click while the request is in flight; the
    // catch below restores the server-known value if the write fails.
    data.allowHttp = wanted;
    state.prefBusy = true;
    setLinkError("");
    render();
    try {
      const reply = await api("/online/preferences", {
        method: "POST",
        body: { allow_http: wanted },
      });
      // Fixed contract: the write returns the full state. Adopt it as-is so an
      // unconfirmed value is never reported as saved.
      acceptState(reply);
      state.state = resolveState(state.data, state.state);
      toast(state.data.allowHttp === true ? "已允许明文 HTTP 连接" : "已关闭明文 HTTP 连接", "ok");
    } catch (err) {
      // Only restore the snapshot we mutated: a poll that adopted newer state
      // during the flight already carries the server-known value.
      if (state.data === data) data.allowHttp = previous;
      setLinkError(errorText(err));
    } finally {
      state.prefBusy = false;
      // The address field was judged under the previous mode: turning the switch
      // on clears a stale insecure-URL rejection so 登录大厅 works right away,
      // turning it off surfaces that rejection again for an http address.
      if (typeof revalidateUrl === "function") revalidateUrl();
      render();
      schedulePoll();
    }
  }

  /** Manual connect with saved credentials; never changes the startup preference. */
  async function connect() {
    const data = state.data;
    if (!data || !data.configured || !data.writable || linkActionInFlight()
        || data.active || data.connected) return;
    cancelForget();
    state.linkAction = "connect";
    state.error = "";
    setLinkError("");
    render();
    try {
      const reply = await api("/online/connect", { method: "POST", body: {} });
      acceptState(reply);
      state.state = resolveState(state.data, "ok");
      // The backend may return active without connected: that is 「连接中」,
      // not a success. Only a ready connection toasts success.
      if (state.data && state.data.connected) toast("已上线在线大厅", "ok");
      else toast("正在连接在线大厅…", "info");
      showOnlineTab();
    } catch (err) {
      setLinkError(errorText(err));
      // The landing card (#online-connect-prompt) offers the same connect with
      // the drawer closed, where the inline error is not visible: keep the
      // failure reachable from both entry points.
      toast(errorText(err), "error");
    } finally {
      state.linkAction = "";
      render();
      schedulePoll();
    }
  }

  /** Temporary offline: keep credentials and startup preference, just disconnect. */
  async function disconnect() {
    const data = state.data;
    if (!data || !data.writable || linkActionInFlight() || (!data.active && !data.connected)) return;
    cancelForget();
    state.linkAction = "disconnect";
    state.error = "";
    setLinkError("");
    render();
    try {
      const reply = await api("/online/disconnect", { method: "POST", body: {} });
      acceptState(reply);
      state.state = resolveState(state.data, "idle");
      toast("已离线；登录和启动设置都还保留", "ok");
    } catch (err) {
      setLinkError(errorText(err));
    } finally {
      state.linkAction = "";
      render();
      schedulePoll();
    }
  }

  return { saveAutoLogin, saveAllowHttp, connect, disconnect };
}