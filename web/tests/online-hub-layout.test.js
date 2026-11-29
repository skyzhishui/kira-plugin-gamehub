/* online-hub-layout.test.js — 大厅「独立视图 + 三块 + 弹窗」的静态结构契约。
 *
 * 只锁结构，不锁像素（像素与交互由 chrome-online.mjs 量）：
 * 1) 视图是 tab + 整页面板，本地入口仍在本地面板里；
 * 2) 大厅三块各有标题、计数容器与可滚动 body；
 * 3) 建房 / AI 开桌是弹窗，取消走表单 submit（不发请求），没有常驻选择器；
 * 4) 轮询重建时草稿/滚动/浮层的保护点还在。
 *
 * Run: cd web && node --test tests/online-hub-layout.test.js
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const html = read("index.html");
const js = read("online-hub.js");

test("视图切换是 tab + 两个整页面板，本地入口保持在本地面板内", () => {
  assert.match(html, /<nav class="hub-tabs" role="tablist"/);
  assert.match(html, /id="tab-local"[^>]*role="tab"[^>]*aria-selected="true"[^>]*aria-controls="panel-local"/);
  assert.match(html, /id="tab-online"[^>]*role="tab"[^>]*aria-controls="panel-online"/);
  assert.match(html, /<div id="panel-local" class="hub-panel" role="tabpanel"/);
  assert.match(html, /<div id="panel-online" class="hub-panel hidden" role="tabpanel"/);
  // 本地入口（棋桌列表）落在 panel-local 里，不能被搬到在线面板。
  const localStart = html.indexOf('id="panel-local"');
  const onlineStart = html.indexOf('id="panel-online"');
  const localGames = html.indexOf('id="games-grid"');
  assert.ok(localStart > 0 && onlineStart > localStart, "两个面板都要存在且顺序固定");
  assert.ok(localGames > localStart && localGames < onlineStart, "本地棋桌入口必须留在本地面板");
});

test("视图切换并入页头同一行：状态 / 玩家身份 / 在线大厅 / 视图切换", () => {
  // 旧结构是 header 下面的独立 <nav>；现在 tab 必须留在 .hero-bar 里，
  // 一行放完并省掉整行高度。
  const barStart = html.indexOf('<div class="hero-bar">');
  const navAt = html.indexOf('<nav class="hub-tabs"');
  const headerEnd = html.indexOf("</header>");
  assert.ok(barStart > 0 && navAt > barStart, "tab 导航要落在 hero-bar 之后");
  assert.ok(navAt < headerEnd, "tab 导航要留在 </header> 之内，不再另起一行");
  assert.doesNotMatch(html, /<\/header>\s*<nav class="hub-tabs"/, "页头之后不能再有独立 tab 导航行");

  // 直接子节点判定：从 hero-bar 开标签扫到 nav，div/details 必须仍未闭合（深度 1）。
  const slice = html.slice(barStart, navAt);
  const depth = (slice.match(/<(div|details)\b/g) || []).length
    - (slice.match(/<\/(div|details)>/g) || []).length;
  assert.equal(depth, 1, "tab 导航要是 .hero-bar 的直接子节点");

  // 同一行里其它三样仍在：连接状态、玩家身份、在线大厅。
  for (const id of ['id="hub-conn"', 'id="identity"', 'id="online"']) {
    const at = html.indexOf(id);
    assert.ok(at > barStart && at < navAt, `${id} 要排在 tab 导航之前`);
  }

  const css = read("app.css");
  // 窄屏：tab 整行落到第二行并铺满，仍是同一条导航。
  assert.match(css, /@media \(max-width: 720px\) \{\s*\.hero-bar \.hub-tabs \{ flex: 1 1 100%; \}/,
    "窄屏要让 tab 独占第二行");
  assert.match(css, /\.hero-bar:has\(\.identity\[open\]\) \{ align-items: flex-start; \}/,
    "折叠卡展开时整行顶部对齐，弹层不被撑到中间");
  assert.doesNotMatch(css, /\.hub-tabs \{[^}]*align-self: flex-start/, "tab 不再作为独立块对齐");
});

test("在线面板占用整页宽度，未连接时有独立落地卡", () => {
  assert.match(html, /id="online-hall"/);
  assert.match(html, /id="online-connect-prompt"/);
  assert.match(html, /id="online-connect-open"/);
  assert.match(read("app.css"), /\.hub-inner\.is-online \{ max-width:/);
});

test("大厅三块：标题 + 计数 + 可滚动 body + 空状态", () => {
  for (const fn of ["rosterBlock", "roomsBlock", "lobbyChatColumn"]) {
    assert.match(js, new RegExp(`function ${fn}\\(`), `缺少 ${fn}`);
  }
  assert.match(js, /function blockHead\(/, "缺少块标题组件");
  assert.match(js, /block-count/, "计数要挂在块标题里");
  assert.match(js, /function blockEmpty\(/, "缺少空状态组件");
  assert.match(js, /el\("div", "block-body"\)/, "在线/房间块要有自己的滚动容器");
  // 聊天块自己滚（#lobby-chat），发送区在滚动容器之外。
  assert.match(js, /scroller\.id = "lobby-chat"/);
  assert.match(js, /el\("div", "chat-scroll-wrap"\)/, "聊天滚动容器不能把发送区包进去");
  assert.match(js, /roster-row/, "在线玩家逐行可交互");
  assert.match(js, /room-card/, "房间卡片要有悬停/选中态");
  assert.match(js, /is-selected/, "房间与在线玩家都需要选中态");
});

test("建房与 AI 开桌走弹窗；取消用表单 submit，不常驻占卡片", () => {
  assert.match(html, /<dialog id="room-dialog"/);
  assert.match(html, /<dialog id="agent-dialog"/);
  assert.match(html, /<button id="online-create-open"/);
  assert.match(html, /<button id="online-agent-create-open"/);
  assert.match(html, /<form method="dialog"/);
  assert.match(html, /<button class="btn ghost" value="cancel" type="submit">取消<\/button>/);
  assert.match(js, /function openHubDialog\(/, "缺少弹窗打开helper");
  assert.match(js, /function closeHubDialog\(/, "缺少弹窗关闭helper");
  // 大厅里不再常驻 select + 建房按钮。
  const renderHall = js.slice(js.indexOf("function renderLobbyBlocks"), js.indexOf("function roomCard"));
  assert.doesNotMatch(renderHall, /kindSelect\(|online-create"/, "大厅不应再内联建房选择器");
});

test("轮询保护：草稿、阅读滚动、浮层与 tab 同步点都在", () => {
  assert.match(js, /lobbyDraft/, "草稿要存状态");
  assert.match(js, /lobbyScroll/, "阅读滚动要存状态");
  assert.match(js, /captureLobbyScroll\(\)/);
  assert.match(js, /restoreLobbyScroll\(\)/);
  assert.match(js, /ONLINE\.lobbyMenu \|\| ONLINE\.lobbyMention/, "浮层打开时暂停重绘");
  assert.match(js, /function syncOnlineTab\(/);
});

test("角色标签与徽标：玩家/AI、本机玩家紫色「你」、本机 AI「队友」", async () => {
  const { profileLabel } = await import("../shared/online.js");
  assert.equal(profileLabel("human"), "玩家");
  assert.equal(profileLabel("agent"), "AI");

  // 徽标只看本机身份：isLocalAgent 与 profiles.agent.identity_id 比较。
  assert.match(js, /function isLocalAgent\(person\)/);
  assert.match(js, /function isLocalAgent[\s\S]{0,260}identity_id === (?:mine|person)\.identity_id/,
    "isLocalAgent 必须按 UID 与本机 AI 比较");
  assert.match(js, /function personNameRow\(/, "名册/档案共用名字行");
  assert.match(js, /if \(isLocalAgent\(person\)\) row\.appendChild\(agentBadge\(\)\)/,
    "只有本机 AI 才加「队友」徽标");
  assert.match(js, /if \(you \|\| isLocalHuman\(person\)\) row\.appendChild\(youBadge\(\)\)/,
    "本机玩家才加「你」徽标");
  assert.doesNotMatch(js, /sub\.push\("这台机器"\)/, "「这台机器」不能再作为副标题出现");
  assert.doesNotMatch(js, /会接 @/, "旧徽标文案应移除");

  const css = read("app.css");
  assert.match(css, /\.you-badge \{[^}]*color: var\(--pink-deep\)/, "「你」用紫色变量");
  assert.match(css, /\.agent-badge \{/, "「队友」徽标样式");
  assert.match(css, /html(?:\[data-theme="dark"\]|\.dark) \.you-badge/, "暗色主题要有可读覆盖");
});

test("聊天滚动条与房间卡片自适应样式", () => {
  const css = read("app.css");
  // WebKit 与 Firefox 两套；gutter 稳定，避免出现/消失时抖布局。
  assert.match(css, /scrollbar-gutter:\s*stable/, "滚动条出现/消失不得引起布局抖动");
  assert.match(css, /scrollbar-width:\s*thin/, "Firefox 细滚动条");
  assert.match(css, /scrollbar-color:\s*var\(--sky-light\)/, "Firefox 用主题色");
  // 只给 Gecko 设 scrollbar-width/color：在 Blink 上设了会让 ::-webkit-scrollbar 失效。
  assert.match(css, /@supports \(-moz-appearance: none\)[\s\S]{0,200}scrollbar-width:\s*thin/,
    "Firefox 的细滚动条要圈在 @supports 里");
  assert.match(css, /::-webkit-scrollbar\s*\{[^}]*width:\s*8px/, "WebKit 细滚动条");
  assert.match(css, /::-webkit-scrollbar-thumb/, "WebKit 滑块样式");
  // 房间列表是自适应 grid，卡片不写死宽度/高度。
  assert.match(css, /\.room-list\s*\{[^}]*grid-template-columns:\s*repeat\(auto-fill,\s*minmax\(min\(100%,\s*15rem\),\s*1fr\)\)/);
  const card = css.match(/\.room-card\s*\{([^}]*)\}/)?.[1] || "";
  assert.doesNotMatch(card, /\bwidth:\s*\d+px/, "卡片不要固定像素宽");
  assert.doesNotMatch(card, /\bheight:\s*\d+px/, "卡片不要固定像素高");
});

test("在线大厅：桌面（>=1041）吃满一屏，卡片随高度拉伸（CSS 派生）", () => {
  const css = read("app.css");
  const start = css.indexOf("@media (min-width: 1041px) {\n  .hub-inner.is-online { height: 100%");
  assert.ok(start > 0, "找不到大厅满屏的桌面断点");
  const block = css.slice(start, start + 1600);
  assert.match(block, /\.hub-inner\.is-online \{ height:\s*100%;\s*min-height:\s*0; \}/,
    "在线视图从 hub-inner 开始限高");
  assert.match(block, /#panel-online\s*\{[^}]*flex:\s*1 1 auto;\s*min-height:\s*0/);
  assert.match(block, /#online-hall\s*\{[^}]*flex:\s*1 1 auto;\s*min-height:\s*520px/,
    "短窗口用 520px 兜底，低于它回页面滚动");
  assert.match(block, /#online-lobby\s*\{[^}]*flex:\s*1 1 auto;\s*min-height:\s*0/);
  // 卡片里的滚动容器不再被 42vh / 30vh 截住：列表自己滚，聊天吃满。
  assert.match(block, /#online-lobby \.block-body \{[^}]*max-height:\s*none/);
  assert.match(block, /#online-lobby > \.chat > \.online-chat \{[^}]*max-height:\s*none/);
  assert.match(block, /#online-lobby > \.chat > \.online-compose \{[^}]*margin-top:\s*auto/);
  // 房间满屏规则在后面且带 .is-room-live，优先级更高，不会被大厅规则压掉。
  const roomAt = css.indexOf(".hub-inner.is-online.is-room-live #online-hall");
  assert.ok(roomAt > start, "房间满屏规则必须排在大厅满屏之后");
  // 窄屏不玩 100vh：<=1040 的断点里没有给在线视图限高。
  const narrowAt = css.indexOf("@media (max-width: 1040px)");
  const narrow = css.slice(narrowAt, css.indexOf("@media (max-width: 700px)", narrowAt));
  assert.doesNotMatch(narrow, /hub-inner\.is-online\s*\{[^}]*height:\s*100%/,
    "<=1040 保持内容高度，不套一屏");
});

test("回大厅要摘掉 hidden：房间分支给大厅列加过 hidden", () => {
  const js = read("online-hub.js");
  // 房间/观战分支 lobbySlot.classList.add("hidden")；回大厅若只重画不清类，
  // 三列会整块 display:none，只剩一栏抬头（用户看到的“大厅空白”）。
  const addAt = js.indexOf('lobbySlot.classList.add("hidden")');
  assert.ok(addAt > 0, "房间分支应当隐藏大厅列");
  const from = js.indexOf('ONLINE.hallView = "lobby"');
  const lobbyBranch = js.slice(from, from + 1200);
  const removeAt = lobbyBranch.indexOf('lobbySlot.classList.remove("hidden")');
  const renderAt = lobbyBranch.indexOf('renderLobbyBlocks(lobbySlot, lobby);');
  assert.ok(removeAt > 0, "回大厅必须先摘掉 hidden 再重画三列");
  assert.ok(renderAt > removeAt, "顺序：先摘类再重画");
});
