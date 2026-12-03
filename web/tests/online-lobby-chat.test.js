/* online-lobby-chat.test.js — 大厅聊天渲染/上行载荷/同名消歧的纯逻辑契约。
 *
 * 只测 shared/online.js 里可被 node:test 直接断言的部分（无 DOM）：
 * 1) normalizeEvents 保留权威的 msg_id/seq/ts/avatar_url/mentions 与 msg_id-only 引用；
 * 2) chatPayload 在没引用/@ 时与历史逐字节相同，带 @/引用才追加键；
 * 3) 引用目标不合法时整条降级为普通消息（绝不发半截 quote）；
 * 4) 同名消歧只给撞名的人加 UID 短尾。
 *
 * Run: cd web && node --test tests/online-lobby-chat.test.js
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_CHAT_MENTIONS,
  chatPayload,
  normalizeEvents,
  normalizeChatQuote,
  sharedDisplayNames,
  shortUid,
} from "../shared/online.js";

const sender = { identity_id: "id_agent_4f2a91c8", kind: "agent", display: "诺里", avatar_url: "/v1/avatars/id_agent_4f2a91c8/aa" };

test("normalizeEvents keeps the authoritative message identity and references", () => {
  const [line] = normalizeEvents([{
    msg_id: "m-1", seq: 7, ts: 1764000000, sender, text: "这手我记一下",
    mentions: [{ identity_id: "id_human_91c84f2a", display: "阿空" }],
    quote: { seq: 3, msg_id: "m-0", excerpt: "有人来一盘吗" },
  }]);
  assert.equal(line.msgId, "m-1");
  assert.equal(line.seq, 7);
  assert.equal(line.ts, 1764000000);
  assert.equal(line.uid, "id_agent_4f2a91c8");
  assert.equal(line.avatarUrl, "/v1/avatars/id_agent_4f2a91c8/aa");
  assert.deepEqual(line.mentions, [{ identity_id: "id_human_91c84f2a", display: "阿空" }]);
  assert.deepEqual(line.quote, { msg_id: "m-0", text: "有人来一盘吗" });
});

test("normalizeEvents degrades a malformed quote or mention instead of inventing one", () => {
  const [line] = normalizeEvents([{
    msg_id: "m-2", seq: 8, sender, text: "hi",
    mentions: [{ display: "没有 UID" }],
    quote: { seq: 0, msg_id: "" },
  }]);
  assert.deepEqual(line.mentions, []);
  assert.equal(line.quote, null);
});

test("mentions and quotes survive for agent senders exactly like human senders", () => {
  const [line] = normalizeEvents([{
    msg_id: "m-ai", seq: 5, sender: { identity_id: "id_agent_x", kind: "agent", display: "诺里" },
    text: "@阿空 我先摆好棋盘了",
    mentions: [{ identity_id: "id_human_y", display: "阿空" }],
    quote: { seq: 1, msg_id: "m-1", excerpt: "有人来一盘吗" },
  }]);
  assert.equal(line.kind, "agent");
  // 渲染层只看这些字段，不看 kind：AI 的 @/引用必须照样带出来。
  assert.deepEqual(line.mentions.map((m) => m.identity_id), ["id_human_y"]);
  assert.deepEqual(line.quote, { msg_id: "m-1", text: "有人来一盘吗" });
});

test("a quote keeps only msg_id plus optional local excerpt", () => {
  const [line] = normalizeEvents([{
    msg_id: "m-gone", seq: 9, sender: { identity_id: "id_agent_x", kind: "agent", display: "诺里" },
    text: "刚才那手我记下了",
    quote: { seq: 404, msg_id: "m-404", excerpt: "更早的一条记录" },
  }]);
  assert.equal(line.quote.msg_id, "m-404");
  assert.equal(line.quote.text, "更早的一条记录");
});

test("normalizeChatQuote is msg_id-only and truncates the local excerpt", () => {
  const quote = normalizeChatQuote({ msg_id: "m-9", seq: 2, excerpt: "字".repeat(400) });
  assert.deepEqual(Object.keys(quote).sort(), ["msg_id", "text"]);
  assert.equal(quote.msg_id, "m-9");
  assert.equal(quote.text.length, 160);
  // 旧 seq 不参与校验；没有 msg_id 就不是引用。
  assert.equal(normalizeChatQuote({ seq: 2 }), null);
  assert.equal(normalizeChatQuote({}), null);
  assert.deepEqual(normalizeChatQuote({ msg_id: "m-1", missing: true }), { msg_id: "m-1", missing: true });
  assert.deepEqual(normalizeChatQuote({ msg_id: "m-2", sender: "阿空", text: "你好" }),
    { msg_id: "m-2", sender: "阿空", text: "你好" });
});

test("chatPayload without references is byte-identical to the legacy body", () => {
  assert.deepEqual(chatPayload({ text: "在大厅说一句" }), { text: "在大厅说一句" });
  assert.deepEqual(
    JSON.stringify(chatPayload({ text: "hi", mentions: [], quote: null })),
    JSON.stringify({ text: "hi" })
  );
});

test("chatPayload sends mentions by identity only, deduped and bounded", () => {
  const many = Array.from({ length: 20 }, (_, i) => ({ identity_id: `id_${i}`, display: `人${i}` }));
  const body = chatPayload({ text: "@人", mentions: [{ identity_id: "id_a" }, { identity_id: "id_a" }, { identity_id: "" }, ...many] });
  assert.ok(body.mentions.length <= MAX_CHAT_MENTIONS);
  assert.equal(body.mentions[0].identity_id, "id_a");
  assert.equal(new Set(body.mentions.map((m) => m.identity_id)).size, body.mentions.length);
  assert.ok(body.mentions.every((m) => Object.keys(m).length === 1));
});

test("chatPayload sends only msg_id for a quote, never seq or a client excerpt", () => {
  const body = chatPayload({ text: "回复", quote: { seq: 3, msgId: "m-0", excerpt: "本地猜的摘录" } });
  assert.deepEqual(body.quote, { msg_id: "m-0" });
  assert.deepEqual(Object.keys(body).sort(), ["quote", "text"]);
});

test("an unusable quote is dropped rather than sent half-formed", () => {
  assert.deepEqual(chatPayload({ text: "x", quote: { seq: 3 } }), { text: "x" });
  assert.deepEqual(chatPayload({ text: "x", quote: {} }), { text: "x" });
});

test("shortUid is a stable 4-character tail and empty-safe", () => {
  assert.equal(shortUid("id_agent_4f2a91c8"), "91c8");
  assert.equal(shortUid(""), "");
  assert.equal(shortUid(null), "");
});

test("same display names are flagged for disambiguation, unique ones are not", () => {
  const collisions = sharedDisplayNames([
    { identity_id: "id_a", display: "阿空" },
    { identity_id: "id_b", display: "阿空" },
    { identity_id: "id_c", display: "诺里" },
  ]);
  assert.ok(collisions.has("阿空"));
  assert.ok(!collisions.has("诺里"));
  assert.equal(sharedDisplayNames([]).size, 0);
});
