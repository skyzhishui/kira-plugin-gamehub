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
import { chatPayload, resolveTypedMentions, MAX_CHAT_MENTIONS } from "../shared/online.js";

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

test("链接/路径里的 /@ 与 \\@ 不算提及", () => {
  // 分享出去的地址常带 `/@昵称`，那不是点名，只是 URL 的一段。
  assert.deepEqual(resolveTypedMentions("看这个 https://x/@Nori 说的", ROSTER), []);
  assert.deepEqual(resolveTypedMentions("https://hub/@Nori/@小林", ROSTER), []);
  assert.deepEqual(resolveTypedMentions("路径 C:\\@Nori", ROSTER), []);
  // 正文里真正的词首 @ 照旧解析（标点、空格、中文、行首都算边界）。
  assert.deepEqual(resolveTypedMentions("(@Nori)", ROSTER), [{ identity_id: "id_agent_7f3a" }]);
  assert.deepEqual(resolveTypedMentions("在吗@Nori", ROSTER), [{ identity_id: "id_agent_7f3a" }]);
});

test("大小写映射会改长度的昵称：边界按小写切片判，不读错位", () => {
  // "İ".toLowerCase() 是两个码元，昵称在 src 与 rest 里的长度不一致。
  const people = [{ identity_id: "id_accent_0001", display: "İab" }];
  assert.deepEqual(resolveTypedMentions("@İab x", people), [{ identity_id: "id_accent_0001" }]);
  assert.deepEqual(resolveTypedMentions("@İab 你好", people), [{ identity_id: "id_accent_0001" }]);
  // 后面紧跟名字字符就不算词边界（不能把 "@İabx" 截成 "İab"）。
  assert.deepEqual(resolveTypedMentions("@İabx", people), []);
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

test("挑选区占满 8 个时，手打 @ 不再往里塞（合并后仍是 8 个）", () => {
  const many = Array.from({ length: 12 }, (_, i) => ({
    identity_id: `id_p${i}_x`,
    display: `P${i}`,
  }));
  const text = many.map((person) => `@${person.display}`).join(" ");
  // 挑选区先拿了 8 个：手打区只剩 0 个名额，全部解析出来会被 chatPayload 截掉。
  const picked = many.slice(0, 8).map((person) => ({ identity_id: person.identity_id }));
  const typed = resolveTypedMentions(text, many, { limit: MAX_CHAT_MENTIONS - picked.length });
  assert.deepEqual(typed, []);
  const merged = [...picked, ...typed];
  const body = chatPayload({ text, mentions: merged });
  assert.equal(body.mentions.length, 8);
  assert.deepEqual(body.mentions.map((item) => item.identity_id), picked.map((item) => item.identity_id));

  // 对照：不传 limit 时它自己也能到 8，说明名额是唯一的上限来源。
  assert.equal(resolveTypedMentions(text, many).length, MAX_CHAT_MENTIONS);

  // 挑选区 6 个（P6..P11）+ 手打只剩 2 个名额（正文里的 P0/P1）：合并后正好 8。
  const pickedSix = many.slice(6, 12).map((person) => ({ identity_id: person.identity_id }));
  const typedTwo = resolveTypedMentions(text, many, { limit: MAX_CHAT_MENTIONS - pickedSix.length });
  assert.deepEqual(typedTwo.map((item) => item.identity_id), ["id_p0_x", "id_p1_x"]);
  const pickedSixIds = new Set(pickedSix.map((item) => item.identity_id));
  const mergedTwo = [...pickedSix, ...typedTwo.filter((item) => !pickedSixIds.has(item.identity_id))];
  assert.equal(mergedTwo.length, MAX_CHAT_MENTIONS);
  assert.equal(chatPayload({ text, mentions: mergedTwo }).mentions.length, MAX_CHAT_MENTIONS);
});

test("发送路径确实把 resolveTypedMentions 的并集交给 chatPayload", () => {
  const controller = existsSync(new URL("../online-hub.js", import.meta.url))
    ? "online-hub.js"
    : "hub.js";
  const src = readFileSync(new URL(`../${controller}`, import.meta.url), "utf8");
  assert.match(src, /const roster = lobbyPeople\(\);/);
  // 手打区只能拿剩下的名额：合并后不可能超服务端上限。
  assert.match(src, /resolveTypedMentions\(\s*text,\s*roster,\s*\{\s*limit:\s*MAX_CHAT_MENTIONS\s*-\s*picked\.length\s*\}\s*\)/);
  assert.match(src, /import \{[^}]*MAX_CHAT_MENTIONS[^}]*\}/);
  assert.match(src, /const mentions = \[\.\.\.picked, \.\.\.typed\.filter/);
  assert.match(src, /chatPayload\(\{ text, mentions, quote \}\)/);
});
test("大小写映射会改长度的提及之后，后续 @ 仍能解析（消费游标不混用原文下标）", () => {
  const people = [
    { identity_id: "id_dot_0001", display: "İİİİ" },
    { identity_id: "id_agent_7f3a", display: "Nori" },
    { identity_id: "id_cjk_0002", display: "İİ你" },
  ];
  // "İ" 小写成两个码元：旧的 consumedUntil（原文 start + 小写长度）会越过后一个 @。
  assert.deepEqual(resolveTypedMentions("@İİİİ @Nori", people), [
    { identity_id: "id_dot_0001" },
    { identity_id: "id_agent_7f3a" },
  ]);
  // 没有空格、紧接另一个 @ 也一样。
  assert.deepEqual(resolveTypedMentions("@İİ你@Nori", people), [
    { identity_id: "id_cjk_0002" },
    { identity_id: "id_agent_7f3a" },
  ]);
});
