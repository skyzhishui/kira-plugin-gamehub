import test from "node:test";
import assert from "node:assert/strict";
import { createRoomChatMedia, mountCachedMedia, revokeCachedOnlineMedia } from "../online-room.js";

const voice = (digit = "a") => ({ source: "lobby", kind: "voice", mediaId: digit.repeat(64) });
const flush = () => new Promise((resolve) => setImmediate(resolve));
const ok = () => ({ ok: true, blob: async () => new Blob(["voice"]) });

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function setup(t) {
  const players = [];
  const requests = [];
  const revoked = [];
  let observer;
  class Node extends EventTarget {
    ownerDocument = document;
    childNodes = [];
    isConnected = true;
    hiddenView = false;
    closest() { return this.hiddenView ? this : null; }
    appendChild(child) { this.childNodes.push(child); }
    click() { this.dispatchEvent(new Event("click")); }
  }
  class FakeAudio extends EventTarget {
    paused = true;
    ended = false;
    plays = 0;
    pauses = 0;
    loads = 0;
    constructor(src) {
      super();
      this.src = src;
      players.push(this);
    }
    play() {
      assert.ok(players.every((other) => other === this || other.paused), "no overlapping audio");
      this.paused = false;
      this.ended = false;
      this.plays++;
      return this.nextPlay || Promise.resolve();
    }
    pause() { this.paused = true; this.pauses++; }
    removeAttribute(name) { delete this[name]; }
    load() { this.loads++; }
  }
  const revoke = URL.revokeObjectURL;
  const originals = Object.fromEntries(["document", "Audio", "fetch", "MutationObserver"]
    .map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  globalThis.document = { createElement: () => new Node() };
  globalThis.Audio = FakeAudio;
  globalThis.fetch = () => {
    const request = deferred();
    requests.push(request);
    return request.promise;
  };
  globalThis.MutationObserver = class {
    constructor(callback) { this.callback = callback; }
    observe() { observer = this.callback; }
    disconnect() { observer = undefined; }
  };
  URL.revokeObjectURL = (src) => { revoked.push(src); revoke(src); };
  t.after(() => {
    revokeCachedOnlineMedia();
    URL.revokeObjectURL = revoke;
    for (const [key, descriptor] of Object.entries(originals)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  return { players, requests, revoked, checkConnections: () => observer?.() };
}

test("cached voice reuses its player on pause, resume, and replay; another chip pauses it", async (t) => {
  const { players, requests } = setup(t);
  const [first] = mountCachedMedia(voice()).childNodes;
  const [second] = mountCachedMedia(voice("b")).childNodes;
  assert.equal(requests.length, 0);
  first.click();
  first.click();
  assert.equal(first.textContent, "▶ 语音", "a second click cancels a pending load");
  first.click();
  assert.equal(requests.length, 1, "a restarted load shares the in-flight request");
  requests[0].resolve(ok());
  await flush();
  const [player] = players;
  assert.equal(player.plays, 1);
  first.click();
  assert.equal(player.paused, true);
  assert.match(first.textContent, /继续/);
  const interrupted = deferred();
  player.nextPlay = interrupted.promise;
  first.click();
  assert.equal(player.plays, 2);
  first.click();
  player.nextPlay = null;
  first.click();
  interrupted.reject(new Error("interrupted"));
  await flush();
  assert.equal(player.paused, false, "a stale play rejection does not interrupt a newer attempt");
  assert.equal(players.length, 1);
  second.click();
  assert.equal(player.paused, true);
  requests[1].resolve(ok());
  await flush();
  assert.equal(players.length, 2);
  const other = players[1];
  other.paused = other.ended = true;
  other.dispatchEvent(new Event("ended"));
  assert.equal(second.textContent, "▶ 语音");
  second.click();
  assert.equal(other.plays, 2);
  assert.equal(players.length, 2);
});

test("room disposal releases owned audio and ignores pending play rejection; revocation releases standalone audio", async (t) => {
  const { players, requests, revoked } = setup(t);
  const room = createRoomChatMedia();
  const [chip] = room.mount([voice()]).childNodes[0].childNodes;
  chip.click();
  requests[0].resolve(ok());
  await flush();
  const [player] = players;
  const pending = deferred();
  player.nextPlay = pending.promise;
  chip.click();
  chip.click();
  room.dispose();
  assert.equal(player.paused, true);
  assert.equal(player.src, undefined);
  assert.equal(player.loads, 1);
  pending.reject(new Error("interrupted"));
  player.dispatchEvent(new Event("error"));
  chip.click();
  await flush();
  assert.equal(chip.textContent, "▶ 语音");
  assert.equal(player.plays, 2);

  const [standalone] = mountCachedMedia(voice()).childNodes;
  standalone.click();
  await flush();
  assert.equal(requests.length, 1, "view disposal leaves the shared blob cached");
  const src = players[1].src;
  revokeCachedOnlineMedia();
  assert.deepEqual(revoked, [src]);
  assert.equal(players[1].paused, true);
  assert.equal(players[1].loads, 1);
  assert.equal(players[1].src, undefined);
  standalone.click();
  await flush();
  assert.equal(players.length, 2);
});

test("disposed, revoked, detached or superseded chips cannot start late; hiding a view stops audio", async (t) => {
  const { players, requests, checkConnections } = setup(t);
  const room = createRoomChatMedia();
  const [disposed] = room.mount([voice()]).childNodes[0].childNodes;
  disposed.click();
  room.dispose();
  requests[0].resolve(ok());
  await flush();
  assert.equal(players.length, 0);

  const [revoked] = mountCachedMedia(voice("b")).childNodes;
  revoked.click();
  revokeCachedOnlineMedia();
  requests[1].resolve(ok());
  await flush();
  assert.equal(players.length, 0);

  const [superseded] = mountCachedMedia(voice("c")).childNodes;
  const [detached] = mountCachedMedia(voice("d")).childNodes;
  superseded.click();
  detached.click();
  requests[2].resolve(ok());
  await flush();
  assert.equal(players.length, 0);
  detached.isConnected = false;
  checkConnections();
  requests[3].resolve(ok());
  await flush();
  assert.equal(players.length, 0);

  superseded.click();
  await flush();
  assert.equal(players.length, 1);
  superseded.hiddenView = true;
  checkConnections();
  assert.equal(players[0].paused, true);
  assert.equal(players[0].src, undefined);
});

test("failed loads and media errors leave the voice chip retryable", async (t) => {
  const { players, requests } = setup(t);
  const [chip] = mountCachedMedia(voice()).childNodes;
  chip.click();
  requests[0].resolve({ ok: false, status: 404 });
  await flush();
  assert.match(chip.textContent, /失败/);
  assert.equal(players.length, 0);

  chip.click();
  requests[1].resolve(ok());
  await flush();
  players[0].dispatchEvent(new Event("error"));
  assert.match(chip.textContent, /失败/);
  assert.equal(players[0].paused, true);
  assert.equal(players[0].src, undefined);
  chip.click();
  await flush();
  assert.equal(players[1].plays, 1);
});
