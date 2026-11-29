/* online-chat-mentions.test.js — 手打 @ 解析（两侧共用同一份 shared/online.js）。
 *
 * 只锁纯函数契约与发送路径接线：
 * 1) `@显示名` / `@UID 末 4 位` → 结构化 `{identity_id}`；
 * 2) 重名、重尾、离线、没有 `@` 的昵称都不解析（留给宿主自己的唤醒词）；
 * 3) 正文原样保留，结果去重且最多 8 个；
 * 4) 选择器 @ 与手打 @ 合并后一起去重进 chatPayload。
 *
 * Run: cd web && node --test tests/online-chat-mentions.test.js
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { chatPayload, resolveTypedMentions } from "../shared/online.js";

const ROSTER = [
  { identity_id: "id_human_0001", display: "小林", kind: "human" },
  { identity_id: "id_agent_7f3a", display: "Nori", kind: "agent" },
  { identity_id: "id_twin_aaaa", display: "同名", kind: "human" },
  { identity_id: "id_twin_bbbb", display: "同名", kind: "agent" },
  { identity_id: "id_off_cccc", display: "离线", kind: "human", online: false },
  { identity_id: "id_tail_dddd", display: "尾巴", kind: "human" },
  { identity_id: "id_dup_1234", display: "丙", kind: "human" },
  { identity_id: "id_dup2_1234", display: "丁", kind: "human" },
];

test("手打 @显示名 解析为该身份的 identity_id", () => {
  assert.deepEqual(resolveTypedMentions("@Nori 在吗", ROSTER), [{ identity_id: "id_agent_7f3a" }]);
  assert.deepEqual(resolveTypedMentions("问一下 @小林", ROSTER), [{ identity_id: "id_human_0001" }]);
  // 中文后面直接跟 @ 也算词首；英文/数字连写则不算（避免误伤邮箱）。
  assert.deepEqual(resolveTypedMentions("你好@小林", ROSTER), [{ identity_id: "id_human_0001" }]);
  assert.deepEqual(resolveTypedMentions("mail@Nori 在吗", ROSTER), []);
});

test("没有 @ 的昵称不解析（宿主自己的唤醒词/昵称机制照旧）", () => {
  assert.deepEqual(resolveTypedMentions("Nori 在吗", ROSTER), []);
  assert.deepEqual(resolveTypedMentions("Nori@ 在吗", ROSTER), []);
});

test("重名不猜：撞名的人解析为空", () => {
  assert.deepEqual(resolveTypedMentions("@同名 你好", ROSTER), []);
});

test("离线或不在名册的人不解析", () => {
  assert.deepEqual(resolveTypedMentions("@离线 你好", ROSTER), []);
  assert.deepEqual(resolveTypedMentions("@路人 你好", ROSTER), []);
});

test("UID 末 4 位可解析；短尾重复时不猜", () => {
  assert.deepEqual(resolveTypedMentions("@7f3a 在吗", ROSTER), [{ identity_id: "id_agent_7f3a" }]);
  assert.deepEqual(resolveTypedMentions("@1234 在吗", ROSTER), []);
});

test("昵称最长优先，短昵称不会截断长昵称", () => {
  const people = [
    { identity_id: "id_a_0001", display: "Nori" },
    { identity_id: "id_b_0002", display: "Nori Bot" },
  ];
  assert.deepEqual(resolveTypedMentions("@Nori Bot 在吗", people), [{ identity_id: "id_b_0002" }]);
  assert.deepEqual(resolveTypedMentions("@Nori 在吗", people), [{ identity_id: "id_a_0001" }]);
});

test("只解析，不改正文；同一人多打几次只留一个", () => {
  const text = "  @Nori 在吗？ @小林 一起，@Nori 也来 ";
  const before = text;
  assert.deepEqual(resolveTypedMentions(text, ROSTER), [
    { identity_id: "id_agent_7f3a" },
    { identity_id: "id_human_0001" },
  ]);
  assert.equal(text, before);
});

test("结果按 UID 去重，最多 8 个", () => {
  const many = Array.from({ length: 12 }, (_, i) => ({
    identity_id: `id_p${i}_x`,
    display: `P${i}`,
  }));
  const text = many.map((person) => `@${person.display}`).join(" ");
  const out = resolveTypedMentions(text, many);
  assert.equal(out.length, 8);
  assert.equal(new Set(out.map((item) => item.identity_id)).size, 8);
});

test("选择器的 @ 与手打 @ 合并后一起去重进载荷", () => {
  const picker = [{ identity_id: "id_human_0001", display: "小林" }];
  const typed = resolveTypedMentions("@Nori 和 小林", ROSTER);
  const pickedIds = new Set(picker.map((item) => item.identity_id));
  const merged = [...picker, ...typed.filter((item) => !pickedIds.has(item.identity_id))];
  const body = chatPayload({ text: "@Nori 和 小林", mentions: merged });
  assert.deepEqual(body.mentions, [
    { identity_id: "id_human_0001" },
    { identity_id: "id_agent_7f3a" },
  ]);
  assert.equal(body.text, "@Nori 和 小林");
});

test("发送路径确实把 resolveTypedMentions 的并集交给 chatPayload", () => {
  const controller = existsSync(new URL("../online-hub.js", import.meta.url))
    ? "online-hub.js"
    : "hub.js";
  const src = readFileSync(new URL(`../${controller}`, import.meta.url), "utf8");
  assert.match(src, /const roster = lobbyPeople\(\);/);
  assert.match(src, /const typed = resolveTypedMentions\(text, roster\);/);
  assert.match(src, /const mentions = \[\.\.\.picked, \.\.\.typed\.filter/);
  assert.match(src, /chatPayload\(\{ text, mentions, quote \}\)/);
});