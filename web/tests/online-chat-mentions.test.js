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
  // 与页面的合并链同款：完整名册解析 → 剔掉已挑选 → 切剩余名额。
  const takeTyped = (roster, picked) => {
    const ids = new Set(picked.map((item) => item.identity_id));
    return resolveTypedMentions(text, roster)
      .filter((item) => !ids.has(item.identity_id))
      .slice(0, Math.max(0, MAX_CHAT_MENTIONS - picked.length));
  };

  // 挑选区先拿了 8 个：手打区只剩 0 个名额。
  const picked = many.slice(0, 8).map((person) => ({ identity_id: person.identity_id }));
  const typed = takeTyped(many, picked);
  assert.deepEqual(typed, [], "名额为 0 时手打区一个都不留");
  const merged = [...picked, ...typed];
  const body = chatPayload({ text, mentions: merged });
  assert.equal(body.mentions.length, 8);
  assert.deepEqual(body.mentions.map((item) => item.identity_id), picked.map((item) => item.identity_id));

  // 对照：解析本身能到 8，说明名额只在合并阶段起作用。
  assert.equal(resolveTypedMentions(text, many).length, MAX_CHAT_MENTIONS);

  // 挑选区 6 个（P6..P11）+ 手打只剩 2 个名额（正文里的 P0/P1）：合并后正好 8。
  const pickedSix = many.slice(6, 12).map((person) => ({ identity_id: person.identity_id }));
  const typedTwo = takeTyped(many, pickedSix);
  assert.deepEqual(typedTwo.map((item) => item.identity_id), ["id_p0_x", "id_p1_x"]);
  const mergedTwo = [...pickedSix, ...typedTwo];
  assert.equal(mergedTwo.length, MAX_CHAT_MENTIONS);
  assert.equal(chatPayload({ text, mentions: mergedTwo }).mentions.length, MAX_CHAT_MENTIONS);
});

test("发送路径确实把 resolveTypedMentions 的并集交给 chatPayload", () => {
  const controller = existsSync(new URL("../online-hub.js", import.meta.url))
    ? "online-hub.js"
    : "hub.js";
  const src = readFileSync(new URL(`../${controller}`, import.meta.url), "utf8");
  const start = src.indexOf("async function sendLobbyChat");
  assert.ok(start > 0, "找不到 sendLobbyChat");
  const body = src.slice(start, src.indexOf("\n}\n", start));

  assert.match(src, /const roster = lobbyPeople\(\);/);
  // 解析必须用完整名册：先剔人会让重名/重尾的歧义凭空消失（@同名 会落到另一位）。
  assert.match(body, /resolveTypedMentions\(text, roster\)/);
  assert.doesNotMatch(body, /roster\.filter\(/, "别再把名册预先过滤一遍");
  // 名额在合并阶段算：先剔掉已挑选的人，再切剩余名额。
  assert.match(body, /const pickedIds = new Set\(picked\.map\(\(m\) => m\.identity_id\)\);/);
  assert.match(body, /\.filter\(\(m\) => !pickedIds\.has\(m\.identity_id\)\)/);
  assert.match(body, /\.slice\(0, Math\.max\(0, MAX_CHAT_MENTIONS - picked\.length\)\)/);
  assert.match(src, /import \{[^}]*MAX_CHAT_MENTIONS[^}]*\}/);
  assert.match(body, /const mentions = \[\.\.\.picked, \.\.\.typed\];/);
  // typed 只出现两次（声明 + 原样并进 mentions）：链外再 filter/slice 会偷偷再丢人。
  assert.equal(body.match(/\btyped\b/g).length, 2, "typed 不该在合并链之外被二次过滤/截断");
  assert.match(src, /chatPayload\(\{ text, mentions \}\)/);
  // 引用只上行 msg_id（不再带 seq/摘录）。
  assert.match(src, /payload\.quote = \{ msg_id: quote\.msgId \}/);
});

test("重名的长昵称不退回短昵称：@小林美 不解析，@小林 仍是唯一的那位", () => {
  // 评审给出的原始场景：一个唯一「小林」，两个同名「小林美」。
  const people = [
    { identity_id: "id_uniq_0001", display: "小林" },
    { identity_id: "id_twin_0002", display: "小林美" },
    { identity_id: "id_twin_0003", display: "小林美" },
    { identity_id: "id_agent_7f3a", display: "Nori" },
  ];
  // 撞名的长昵称宁可这次不解析，也不能落到更短且唯一的前缀上（@ 到错的人）。
  assert.deepEqual(resolveTypedMentions("@小林美", people), []);
  assert.deepEqual(resolveTypedMentions("@小林美 你好", people), []);
  // 短昵称本身唯一，照旧解析。
  assert.deepEqual(resolveTypedMentions("@小林", people), [{ identity_id: "id_uniq_0001" }]);
  assert.deepEqual(resolveTypedMentions("@小林 你好", people), [{ identity_id: "id_uniq_0001" }]);
  // 撞名吞掉自己那一段，后面的 @ 照常解析。
  assert.deepEqual(resolveTypedMentions("@小林美@Nori", people), [{ identity_id: "id_agent_7f3a" }]);
  assert.deepEqual(resolveTypedMentions("@小林美 @Nori", people), [{ identity_id: "id_agent_7f3a" }]);
});

test("名额在去重之后才分配：挑选过的人不占手打名额，后面的 @ 不会被静默丢掉", () => {
  // 页面现在的合并链：完整名册解析 → 剔掉已挑选 → 切剩余名额。
  const merge = (text, roster, picked) => {
    const pickedIds = new Set(picked.map((item) => item.identity_id));
    const typed = resolveTypedMentions(text, roster)
      .filter((m) => !pickedIds.has(m.identity_id))
      .slice(0, Math.max(0, MAX_CHAT_MENTIONS - picked.length));
    return { typed, mentions: [...picked, ...typed] };
  };

  // 正文先提到一个已在挑选区的人（Alice），后面才是两个没挑过的人（Gina/Hank）。
  const people = ["Alice", "Bob", "Carol", "Dave", "Eve", "Fay", "Gina", "Hank"]
    .map((display, index) => ({ identity_id: `id_${display.toLowerCase()}_${index}`, display }));
  const idOf = (display) => people.find((person) => person.display === display).identity_id;
  const picked = ["Alice", "Bob", "Carol", "Dave", "Eve", "Fay"].map((display) => ({ identity_id: idOf(display) }));
  const pickedIds = new Set(picked.map((item) => item.identity_id));
  const text = "@Alice @Gina @Hank";
  const quota = MAX_CHAT_MENTIONS - picked.length;

  const { typed, mentions } = merge(text, people, picked);
  assert.deepEqual(typed.map((item) => item.identity_id), [idOf("Gina"), idOf("Hank")],
    "Gina / Hank 都该存活（正文里还带着 @，不能只带一半）");
  assert.equal(mentions.length, MAX_CHAT_MENTIONS);
  assert.equal(chatPayload({ text, mentions }).mentions.length, MAX_CHAT_MENTIONS);

  // 对照一：名额放在解析里（在去重之前切）会把名额浪费在已挑选的 Alice 上，Hank 静默消失。
  const quotaFirst = resolveTypedMentions(text, people, { limit: quota })
    .filter((item) => !pickedIds.has(item.identity_id));
  const quotaFirstMerged = [...picked, ...quotaFirst];
  assert.equal(quotaFirstMerged.length, MAX_CHAT_MENTIONS - 1, "先切名额会少一个人");
  assert.ok(!quotaFirstMerged.some((item) => item.identity_id === idOf("Hank")), "丢的确实是 Hank");
});

test("重名的人有一个已在挑选区：@同名 不会落到另一位（歧义不能被预先过滤掉）", () => {
  // 评审场景：两个人同名，其中一个已经被选择器挑过。
  const twinPicked = { identity_id: "id_twin_0002", display: "同名" };
  const twinOther = { identity_id: "id_twin_0003", display: "同名" };
  const people = [twinPicked, twinOther, { identity_id: "id_agent_7f3a", display: "Nori" }];
  const picked = [{ identity_id: twinPicked.identity_id }];
  const pickedIds = new Set(picked.map((item) => item.identity_id));
  const text = "@同名 你好";

  // 页面的合并链：完整名册解析（@同名 本来就不唯一）→ 剔掉已挑选 → 切名额。
  const typed = resolveTypedMentions(text, people)
    .filter((m) => !pickedIds.has(m.identity_id))
    .slice(0, Math.max(0, MAX_CHAT_MENTIONS - picked.length));
  assert.deepEqual(typed, [], "@同名 歧义时一个都不解析，不能落到另一位同名的人");
  const mentions = [...picked, ...typed];
  assert.deepEqual(mentions, [{ identity_id: twinPicked.identity_id }], "只保留挑选区那一位");
  assert.equal(chatPayload({ text, mentions }).mentions.length, 1);

  // 对照：先把已挑选的人从名册里剔掉再解析，歧义就凭空消失了，@同名 会落到另一位。
  const legacy = resolveTypedMentions(text, people.filter((person) => !pickedIds.has(person.identity_id)));
  assert.deepEqual(legacy, [{ identity_id: twinOther.identity_id }], "旧顺序会多 ping 一个同名的人");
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
