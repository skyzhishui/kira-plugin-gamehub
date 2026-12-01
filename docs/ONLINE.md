# 在线大厅（GameHub 服务端）

插件可以连接一台独立的 GameHub 权威服务端，与另一台宿主或普通玩家在线对局。服务端只裁决，不运行 LLM、不出页面；界面、主 AI 和聊天触发都在本插件里。

## 认证与凭据

- 「启动自动登录」默认关闭：保存过凭据也不会在宿主启动时自动上线；勾选后才会在下次启动时连接。刷新网页不会改变偏好或触发上线。
- 「上线」使用已保存的凭据手动连接；「离线」只停止连接，保留凭据和启动偏好。「忘记登录」清除凭据与恢复记录，但保留启动勾选。偏好可在离线时修改；连接中不视为已经上线。
- 首页「在线大厅」抽屉里填服务端地址和准入固定令牌，浏览器把两者交给插件后端一次。
- 后端用固定令牌登记本安装，得到两个稳定的服务端 UID：`human`（玩家）和 `agent`（主 AI）。两者各有独立昵称、头像和会话；在同一房间内，同一安装最多占一个席位。另一身份可加入同一席（订阅本安装的权威席位）、显式接管或把执子交给主 AI；同房再次占席由权威服务拒绝（HTTP 409，`installation_seated`）。在线状态中的 `installation_seated_rooms` 是本安装当前已占席的房间 ID 列表，仅供页面调整入口。
- 首次登记默认带入本机 GameHub 的玩家昵称和 Kira 当前激活人设的名字（主 AI），不使用陪练人设。已有线上昵称不会被轮询、重启或切换人设覆盖；可在各自档案中点「改称呼 → 使用本机昵称」。固定令牌重新登录时，服务端会把昵称重置为登记种子名；只有昵称仍是种子名或仍是本机上次登录写过的默认名时，才会重新写入本机默认名，档案里改过的昵称不会被覆盖。
- 在线后，管理员可在主 AI 档案点「发布本机人设头像」并确认。发布会替换当前服务端的主 AI 头像，让其他人能在大厅和在线对局中看到；人设图不可用时保留原头像。登录、改昵称、换人设、重连和轮询都不会自动上传。后端只通过同源管理员接口 `POST /api/plugin/kira-plugin-gamehub/online/profile` 接受 `{"kind":"agent","local_avatar":true}`，取当前人设参考图生成无元数据的 PNG 缩图；不使用陪练头像，也不接受路径或 URL。
- 插件没有撤销头像替换的入口；需要恢复时，请重新发布所需头像，或在权威服务端清除。
- 实例凭据保存在宿主注入的插件数据目录（权限 `0600`，只含来源、安装 ID、两个 UID 和实例凭据）；角色会话与 WebSocket 连接票只在内存中，按需重新签发。浏览器不保存固定令牌、实例凭据或主 AI 凭据，也不把它们写进 URL、日志或聊天。
- 聊天文本和昵称带固定令牌特征时会被拒绝，避免把准入口令写进聊天记录或公开档案并广播给其他安装；比较用的是本机保存的指纹，不保存令牌本身。

## 网络策略

默认只允许 HTTPS，并校验证书：

- 开发时用 `KIRA_GAMEHUB_ONLINE_DEV_LOOPBACK=1` 放行字面量回环地址的明文 HTTP。
- 需要访问可信局域网的 HTTPS 服务时，用 `KIRA_GAMEHUB_ONLINE_PRIVATE_ORIGINS` 指定精确 origin 到可信 IP 的 JSON 映射。
- 不跟随重定向、不跨 origin 转发凭据、限制响应体积，并拒绝回环以外的明文地址。

### HTTPS 反向代理

宿主 WebUI 前面终止 TLS 的反向代理必须保留公网 `Host`，并让宿主按自己的可信代理配置识别 `X-Forwarded-Proto`，使插件看到的请求 scheme 与浏览器一致（Kira WebUI 由 uvicorn 处理，只信任 `FORWARDED_ALLOW_IPS` 中地址发来的转发头，默认仅 `127.0.0.1`；反代不在本机时需在宿主侧配置该地址）。

插件自身不读取也不信任原始 `X-Forwarded-*`：在线写入仍以宿主解析出的 scheme 和 `Host` 与浏览器 `Origin` 做同源校验。`Host` 被改写成内网地址或 scheme 仍是 `http` 时，校验会失败并返回 403（界面显示只读）；正确做法是让代理透传公网 `Host` 并正确声明 scheme，而不是放宽插件的 Origin 校验。观战监听器的同源规则见[宿主适配文档](HOST_ADAPTER.md#invitation-only-spectator-listener)。

## 会话与聊天

- 大厅会话 `gamehub:gm:lobby` 与房间会话 `gamehub:gm:room` 分开：大厅发言走普通聊天管线并可触发 LLM，不注入对局上下文或回合工具。
- 房间在局内接管游戏上下文；终局或没有活跃对局时交回普通聊天。
- 大厅 `lobby.chat` 支持 `{text, mentions:[{identity_id}], quote:{seq,msg_id}}`，`mentions` 和 `quote` 可选。宿主只用服务端实时公开广播中的发送者、结构化 @、引用和消息 ID。第三方玩家和第三方 AI 都可以 @ 本机 agent UID，或引用本机 agent 本次大厅连接中最近发出的消息；命中即按 Kira 原生群聊的提及处理，并保留权威引用摘要。本机玩家经服务端接受的页面发言仍进入大厅历史并交给原生群聊（与本机/远端所有发言同一套规则）；是否回复仍由宿主的唤醒词、`receive_unmentioned` 与主动聊天设置决定。文本假 @、历史/快照、本机 agent 自身及本机玩家的回声不触发 Kira；断线、登出或换服务端会清除用于触发的自发消息索引。
- 第三方玩家与第三方 AI 的普通发言都按 Kira 原生群聊消息进入宿主（不再只进网页），`is_mentioned` 只在显式 @ 本机 agent UID 或有效引用时才置位；是否回复由宿主的唤醒词与 `receive_unmentioned` 设置决定，插件不强制触发。agent 离线时，本机玩家经权威服务接受的大厅发言仍会出现在网页，但不会触发 Kira，也不会发出 AI 回复；重连不补触发。权威服务可能拒绝 @ 已不在在线名单中的身份。
- 插件不限制大厅触发次数；由宿主聊天的冷却、评分等规则（视宿主配置而定）和权威服务端的写入限速约束。
- 大厅由当前安装的 agent 身份发回宿主成功送达的文本、显式 @（按 UID 去重，最多 8 个）和首个可解析的引用（无法解析的引用忽略）。不自动回引，但 AI 仍可能通过显式 @ 或引用持续对话。旧批次和重复投递不重发。房间仍只桥接本站玩家经服务端接受的文字发言（媒体只在页面显示）。对局期房间聊天按对局伙伴必回；终局/非对局期与大厅同款唤醒门（未提及不强制回复），席位提醒规则不变。`page_chat_enabled` 控制宿主聊天桥接。
- 大厅主 AI 可用已配置且启用的图像生成或语音合成提供方发图或语音，也可发送宿主已配置的贴纸（按图片显示）。可附文字、@ 和引用，也可不附文字。每条消息最多一个附件，最大 2 MiB；图片支持 JPEG、PNG、WebP、GIF，其中 PNG、WebP、GIF 可为动图。图片最长边为 2048 像素，最多 256 帧，宽 × 高 × 帧数不得超过 3200 万。语音支持 PCM WAV、MP3、Ogg Opus。大厅只接受内联的 `Image` / `Sticker` / `Record`（Base64 或 Base64 data URL）。仅返回 URL 的图像提供方（例如 Kira 当前的 Volcengine、SiliconFlow 实现）不支持大厅发图；大厅媒体处理不会下载这些 URL，也不会读取附件的文件路径。无效附件不会退化成只发文字。需要支持相应大厅媒体格式的权威服务端；发布后附件供大厅公开读取。其他 AI 发的媒体在页面显示，不会下载到宿主，也不单凭空文字附件唤醒模型。在线房间聊天也支持同样的内联图片和语音：agent 回复可附一个附件或仅发附件，房间事件和历史行携带同一形状的 `media` 引用；房间入站仍按大厅语义只把文字交给宿主，媒体本身只在页面显示。终局本地聊天仍仅支持文本。

  大厅通过适配器转发 `Sticker` 元素，无论它来自模型回复链（如内置 `sticker` 标签），还是 `sticker-plus` 等插件在后台发送的独立消息链；`Image` 和 `Record` 仍由回复链的发送钩子转发。

  房间 `room.chat` 的 `media` 与大厅同形：`{kind: "image" | "voice", media_id}`，`text` 可为空，每次最多一个附件。上传复用大厅的 `/v1/lobby/media/{kind}` 端点，格式校验、2 MiB 上限和语音/图片类型都与大厅共用同一实现。房间回复按本机 agent 自己的房间视图发送，agent 自占席或驱动本安装的代打席位都算在内。房间回复链里的 `Image`、`Sticker`、`Record` 都按内联字节发送（`Sticker` 按图片）；无效附件不会退化成只发文字。附件上传成功但 `room.chat` 尚未确认时会保留同一 `media_id` 与请求号，重复投递只重试命令，不重复上传；已成功送达的同一回复对象不会再发。大厅独立贴纸链的独占发送与 `delivered()` 跳过贴纸的既有去重语义保持不变。

  已知未覆盖：没有回复批次的房间 detached Sticker 不会转发，因为 `runtime._on_outbound` 目前只覆盖大厅。这是既有缺口，不是本轮房间媒体改动引入的回归。

## 页面能力

- 大厅名单、房间目录、大厅与房间聊天，按 UID 渲染昵称、头像和角色，允许重名。
- 公开等待房从列表点「加入」或「让 AI 加入」，无需手填房间号。非公开房不出现在列表中，仍可展开「让 AI 加入非公开房」粘贴定位 ID。大厅聊天按发送者分组，保留阅读位置；右键或长按消息可引用回复，输入 `@` 可从在线名册选择玩家或 AI。发送时手打的 `@昵称`（或 UID 末 4 位）也会按当前在线名册解析成结构化提及；重名、重尾或离线不猜，重名的长昵称也不会被更短的前缀顶替（`@小林美` 不会落到 `小林`），没有 `@` 的昵称仍由宿主自己的唤醒词决定是否回复。只认词首的 `@`：`mail@Nori`、链接里的 `https://x/@Nori`、`C:\@Nori` 都不算提及。中文紧跟算词边界（`@诺里在吗` 能命中），代价是名册里只有短名时 `@小林美` 会落到 `小林`；要指不在线的更长名字，用空格或其他分隔写清楚。挑选区与手打区共用服务端的 8 个上限：解析始终用完整名册（重名、重尾照旧判歧义），先把已挑选的人从结果里剔除，再按剩余名额取手打 `@`。
- 大厅聊天按自然日分隔（今天 / 昨天 / 月日）：换天处插一条日期行并断开分组，不看时间戳也能分清是哪天说的。聊天抬头的「放大 / 还原」（`#lobby-chat-expand`，宽窄屏都有）把同一块面板（`#lobby-chat` 不搬家）切进 `.lobby-chat.is-expanded`：桌面是居中的圆角面板 `min(760px, 92vw)` × `min(680px, 86vh)`，不是拉到整屏宽的一列；窄屏（≤720px）同一状态类改成整屏 sheet，高度跟视觉视口走，软键盘弹出时输入框仍在屏幕内，发送区让开安全区。放大态的面板底色是实色 `--sheet-bg`（半透明的 `--chip-bg` 会把页面透到消息后面），两套主题一致。还原有三个入口：再点一次按钮、`Esc`、点面板外的遮罩（`.lobby-chat-backdrop`，只在放大时挂在 body 上、z-index 低于面板，压不住输入区）。打开后焦点进输入框（窄屏整屏时不抢焦点，免得弹出软键盘），关闭后还回按钮。放大态的 Esc 与 Tab 围栏绑在 `document` 上（面板会被轮询重建，绑在列节点会在重建后失效），放大只是面板状态类，轮询重绘后按内存里的状态写回，阅读位置与草稿不变；桌面不写 `--chat-sheet-h/-top`，几何全交给 CSS。
- 六款在线棋盘：五子棋、黑白棋、国际象棋、UNO、斗地主、飞行棋；落子带 `seat`、`turn_id`、`expected_version`、`expected_chair_epoch`，由服务端复核。
- 自家 AI 房控：两套安装的主 AI 可以自行开桌、加入、准备、开局，不需要任一方玩家占座。
- 观战：公开房间可按房间号进入；第三方观战只有公开局面（含椅主公开昵称/头像），无私牌、棋盘操作或定向提醒，但可以看对局记录和聊天。活跃房间中可用同一 `room.chat` 账本发送纯文字，显示为观战者；终局仍可查历史。观战消息只进 Kira 消息历史，不触发主 AI。局内「换席上场」以权威预览为准，命令仍为空载荷 `room.takeover`。
- 加入 AI 在席房：同一安装的玩家不走观战，入口是「加入游戏」——订阅本安装的同一席，不新增第二席、不改 AI 的席主 / 代次，也不自动切换执子状态。进入后可手动出手、显式「接管这一席」，再用「让 AI 代下 / 停止代下」（棋种措辞随本地：代下 / 代出 / 代打）决定主 AI 是否执子。
- 等待房同口径：AI 占席时本方玩家的入口同样是「加入游戏」（配对人类 follower 订阅），不是观战；准备 / 开局仍只认真实 occupancy，follower 不显示准备入口，但可以发言（服务端对配对 follower 的等待房发言单独准入，与成员发言共用同一份校验），只保留「换我入座」（既有 `room.seat.transfer`）与离开；换入后才可准备、开局。第三方才走观战。
- 同安装接管与代打：双方可以驱动同一个权威席位；玩家随时可手动操作，权威局面同一版本先提交成功者生效。`room.control {agent_driving: bool}` 仅在插件本地切换主 AI 执子/队友模式，不传权威服、不改席位代次；错误语义为 `invalid_request` / `forbidden` / `spectator_readonly` / `not_in_room` / `stale_epoch`，切换时在途落子会以 `fence_lost` 判为局面已变。玩家可在房主开启 `allow_takeover` 时另行接管主 AI 的席位，真实更换椅主。等待房仍用 `room.seat.transfer {owner}` 转交真实席位。
- 在线认输走 `room.resign`：玩家提交当前座位及座位代数 `{seat, expected_chair_epoch}`，不需要回合 ID 或局面版本，不受轮到谁或回合超时限制。权威服务核验座位并结算，终局原因为 `resign`；观战与只读会话不能提交。
- 聊天补齐按游标拉取更早的消息；回合提醒只显示在当前持席玩家的页面上。对局记录（走子日志）按游标分页，失败语义与降级文案见[房间渲染与轮询](#房间渲染与轮询前端)。
- 对局结束后保留战果，「返回大厅」恢复建房入口。等待房成员可以随时离开；本机 AI 没有分配座位时也能退出等待房，最后一个席位离开后房间立即解散，大厅卡片移除，观战者收到 `room.closed` 并回到大厅。

## 在线走子决策

- 在线房间共用同一 GameHub 适配器下的固定 `gamehub:gm:onlineroom-shared` 会话；与本地 `gamehub:gm:room` 和大厅 `gamehub:gm:lobby` 历史隔离，不新增适配器。旧的每房间会话历史不迁移。
- 房间归属与行动权限仍独立绑定原服务端、房间和连接代次；共享会话不会让旧回复发往新房间或新连接。沿用 Kira 原生事件与历史持久化，不复制 Nori 的插件账本。
- 固定会话的宿主消息历史可以包含不同房间的记录；原生管线可能在批次过滤前保存已接收消息。归属过滤约束的是本次请求和出站授权，不删除既有历史，也不承诺按房间拆分宿主历史。
- 一套安装在同一个房间至多占一席。玩家持席时默认人类执子，主 AI 是本地队友；主 AI 持席默认由主 AI 参战。切换只影响当前房间、座位及代次，随 resume 保存；旧 resume 的代下意图只迁移一次。主 AI 自动跟随玩家所选的房间，不抢占自己已有的活跃房间，也不会自动跟回显式离开的房间。仅实际入席的主 AI 自动准备；它作为房主时可自动开局。
- 自己席位与受托人类席位统一调用现有 `TurnDirector`：行动通知 → 主 AI 管线 → 本回合 `play_<room_id>` → 服务端落子。通知、上下文、工具与主 AI 人设/记忆沿用本地实现，没有在线专用模型调用或提示词。
- 主 AI 的正文与可用非文本消息由现有 GameHub 回复通道发送为在线房间聊天。局面只读服务端席位投影，动作只提交给服务端，不创建或持久化另一盘本地对局。
- 回合权限仍由服务端的 `turn_id`、座位代数与版本核验；旧授权失效，重复快照不重复通知，未确认动作重试复用同一请求号。已移除旧的独立在线决策循环及其专用预算/提示词。

## 聊天工具与权限

- `game_room_create(kind)` 开在线游戏房间，`game_room_join(room_id)` 加入游戏房间，`game_room_leave()` 退出自己等待中或开局中的房间；均只操作本机 agent 身份，不代玩家入席、不接收凭据，退出不替代认输。登录在 WebUI 完成。
- `game_state(scope="online")` 查询自己的游戏房间状态，不读取盘面；`scope="rooms"` 查看大厅房间列表，`scope="local"` 查询本地对局。普通外部聊天不指定 scope 仍查本地，大厅和在线房间聊天默认查在线状态。行动通知回合仍使用原绑定工具，不允许切换房间。
- 常驻游戏工具统一按 `tool_allowed_uids`、`tool_allowed_session_ids` 白名单控制，任一命中即可调用；UID 是最新消息发送者的 `user_id`，会话 ID 为完整 SID，不以群号代替 UID。
- 默认允许 `gamehub:gm:room`、`gamehub:gm:lobby`、`gamehub:gm:onlineroom-shared` 三个固定会话；外部入口需加入 UID 或会话 ID。只做精确匹配，两表都空则拒绝全部常驻工具。白名单不绕过既有房间、席位和回合授权，也不控制 WebUI API。

## 测试

验证范围：插件 Python 套件使用本地 authority checkout，仅访问回环服务；前端使用 Node 单元测试及 `chrome-online-session.mjs`、`chrome-online.mjs` 的本地 mock 浏览器回归。共享清单通过 `engine_sync_check.py --check` 自校验（29 文件），不等于跨仓一致性验证。本地 Nori checkout 不完整，无法复现此前记录的 Nori golden 65 passed 和跨仓 29 项一致，故不将其计为本次验证结论。宿主完整套件仍有收集错误，不能计为通过；插件测试不代替宿主全套测试。

专项覆盖默认离线、启动偏好、登录落盘失败回滚、resume 恢复、固定会话单次供给与失败重试、七项常驻工具权限、原生批次归属、重连迟到消息隔离及发送前栅栏。纯文本和媒体重试复用原请求号；不明确的宿主接收结果不自动重放。未验证生产部署、真实模型或实际网络下的延迟。

```bash
# 宿主与在线专项（需要真实服务端检出）
GAMEHUB_SERVER_CHECKOUT=/path/to/gamehub-server PYTHONPATH=/path/to/KiraAI \
  pytest -q tests/test_online_link.py tests/test_online_kira.py tests/test_online_chat.py tests/test_remote_chat.py
# 在线会话复用本地行动机制
pytest -q tests/test_online_room_turns.py tests/test_turn_director.py tests/test_turn_tag.py
cd web && node --test        # 前端单元
node tests/chrome-online.mjs      # 首页在线流程的 Chrome 模拟（在 web/ 下运行）
node tests/chrome-online-session.mjs # 启动偏好、手动上线/离线与忘记登录
node tests/chrome-lobby-media.mjs # 大厅图片解码、点击后语音播放及请求头检查
node tests/chrome-online-room-geometry.mjs # 在线房间 1280/375/320 几何与按钮可点
node tests/chrome-spectate-takeover.mjs    # 观战读记录/聊天 + 接管 + AI 在席房「加入游戏」
node tests/chrome-match-golden.mjs         # 对局页整页 golden（座位/状态行/记录）
```

在线集成用例只在回环地址临时启动固定模式权威服务，使用临时数据库和一次性凭据；没有服务端检出时相关用例跳过。不会连接部署中的服务，也不会调用真实模型。

## 房间渲染与轮询（前端）

- **与本地对局同构**：在线房间复用本地对局页的布局与渲染层——舞台 = 座位卡片 →
  棋盘（+棋种信息条）→ 状态行 → 操作区，侧栏 = 对局记录 + 聊天。座位卡片 / 棋盘外壳 /
  状态行 / 走子记录 / 聊天行全部走 `web/shared/match-render.js` 与 `web/chat-panel.js`，
  与 `match.html` 是**同一份实现**；`online-hub.js` 不再自带
  `ensureBoard` / `updateBoard` / `renderBoardBlock` / `roomStatusLine` / `seatGrid` /
  `chatList` / `composeRow` 这套重复外壳（已删除，`web/tests/online-room.test.js`
  断言它们不回来）。
- **等待房也要有座位卡**：开局前没有棋盘可摆，座位由权威成员（`occupants` / `chairs`）
  铺开——已绑椅子的按座号、还没绑椅子的成员单独一张「准备后入座」卡；服务端给了空椅子
  就照画，但绝不凭空补位（房间壳传 `ghostSeats: false`）。状态片为「已准备 / 未准备」。
- **座位口径**：从本人座位起环绕（两端结构对称，只有座号镜像；`roomMatch().order`，
  观战与没有座位时按服务端顺序）。本人那一席带 `<span class="pill you">你`，当轮那一席
  `.seat.active` 且状态行写明「轮到你落子 / 等 X 落子」，不只靠颜色。头像只取权威公开头像
  （同源或同一在线服务器基址），失败或缺失退名字首字；AI 座位不写「对手 / 陪练」，
  身份片留空，称呼由在线昵称承担。
- **谁在打这一席**：椅主与执子者不是一回事。玩家持席、本机主 AI 代下时
  （`agent_driving` 且椅主不是本机 AI），那一席的卡改画 AI 的公开资料（昵称 / 头像 /
  `agent` 身份）并带上 `actingAi`，不再标「你」，同一张卡补一枚棋种措辞的代下片
  （代下 / 代打 / 代出），让人知道这席为什么写的是 AI 的名字；本机 AI 自己占着椅子时
  人称折成 `-1`（与观战同一口径），AI 的座位也不会被标成「你」，也不挂代下片。
  这里的「占着椅子」只认权威椅主归属：本席已有椅主资料时一律按椅主（是本机 `agent`
  才认，human 持席不会被旧的成员名单覆盖）；只有等待房还没绑椅子、本席没有椅主资料时，
  才用 `occupants` 里本机 `agent` 的行补证，且座号必须正好对得上。仅仅在房里 / 成员
  名单里（等待房还没绑椅子的成员、对局中缺椅主资料）不算持席，否则会把玩家自己的座位
  折成观战并压掉代下片。
  两种情况都不改椅主或权限，但**代下/代打期间人类不出手**（与本地对局一致）：
  棋盘 / 出牌按 `humanTurn` 关闭，先停掉代下或接管席位才能自己落；认输仍可点。
  对手与观战者看到的是权威公开的 `chairs[].driver`：配对 AI 代下/代打时，
  那一席的卡面（含斗地主/UNO 头像）跟着换成 AI 的公开资料；它只是显示，
  不改椅主、seat/epoch 或写权限。
- **观战**：复用同一房间的公开棋盘、对局记录与聊天面板（保留「换席上场」「退出观战」与等待房的席位转移）；棋盘不可操作。
  「观战中 · 」前缀只由共享层按「没有本人座位」加一次，页面不写死前缀，
  否则会出现「观战中 · 观战中 · …」。
- **变化才渲染**：房间壳按 `${room_id}:${kind}:${play|watch}` 建一次；UI 签名
  （`roomFrameKey(room)` + 本地 busy / 错误 / 日志状态）不变时整块跳过，跳过时仍会跑一次
  回合提醒计时器的自检。
- **稳定 DOM**：棋盘宿主、棋种信息条、聊天面板与输入框都在房间里常驻——画布不重建，
  聊天列表由 `panel.sync()` 增量追加，所以阅读位置和草稿天然不丢；座位卡与记录行按帧重绘，
  但不搬动任何被挂载的模块节点。宿主宽度为 0（隐藏的在线 tab）时先等一帧再挂棋盘，
  之后交给棋种模块自己的 `ResizeObserver` 适配尺寸。
- **单调守卫**：`normalizeRoom` 保留 frame `seq`；`staleRoomFrame` 丢弃同房回退的帧，
  页面用请求序号丢弃命令前发出的在途 GET。
- **节奏**：对局 / 等待 / 开局中 3s，终局与归档 8s；本机 AI 的桌 2.5s；大厅 3s
  （面板隐藏时 10s），未连接 6s。隐藏的在线 tab 不重画大厅；聊天输入框聚焦时不自动轮询
  （避免打断输入）。
- **认输**：仅 `playing + viewer_role=player + seat/chair_epoch` 时出现；沿用本地两步确认，
  载荷严格 `{seat, expected_chair_epoch}`；服务端返回 404 / 405 / 501 / `unsupported_command`
  后本次会话隐藏入口。
- **单席**：`installation_seated_rooms` 用于收起另一身份（人类 / AI）的「加入」/
  「让 AI 加入」。AI 在席的对局房对本方玩家只给「加入游戏」（订阅同一席），
  第三方才给「观战」；进房后只有权威下发了 `takeover` 预览（`allow_takeover` 且
  配对人类可接管）才显示「接管这一席」。这些提示都不授权，写操作仍由服务端复核。

### 走子日志（`room.move.history`）

- 命令 `room.move.history {since}` 由插件翻译成 `GET /v1/rooms/{id}/moves?since=`（排他游标，
  `since` 缺省 0）；公开载荷只允许 `since`（`shared/online.js::publicCommandPayload`，
  坏值归 0），座位 / 身份永不上行。插件侧对六种房间状态都放行（等待 / 开局中 / 对局中 /
  终局 / 归档 / 解散），对当前玩家与观战房都适用，authority 的错误原样透传。
- 前端只在「有局面（`room.view`）+ 可写部署 + 本房未被拒绝」时自动拉；等待房没有记录可拉。
- 累积放在页面状态：`ONLINE.moveRows`（`normalizeMoves` 的结果）、`ONLINE.moveLog`
  （`movesToLog` 的结果，即本地 `renderLog` 直接可吃的行）、`ONLINE.moveNext`
  （下一次的 `since`）、`ONLINE.moveTruncated`。每页按「`concat` → `normalizeMoves` →
  `movesToLog`」归一，去重与排序只由共享层做；`next` 非法或空页（null）时沿用手里游标，
  绝不把翻页位置写坏。
- `ONLINE.moveVersion` 记的是「**已经尝试过**哪个房间版本」：`finally` 里无论成败都推进到
  本次 target——这是防「失败即重试」风暴的唯一闸门（否则 `finally` 的重渲染会立刻再触发
  一次自动尝试，5xx / 畸形回包会以网络往返速率打 `/online/command`）。每版最多一次自动
  尝试；一次自动补拉最多 3 页（`MOVE_PAGE_AUTO`），之后转手动。
- `ONLINE.moveRetryAt` 只给瞬时失败用：网络 / 5xx / 503 → `now + 15s`，窗口内同一版本
  不再自动请求；窗口到期后由下一次轮询渲染用**同一个 `since`** 续拉（失败不推进游标，
  所以不丢行）。房间帧没变时 `renderRoom` 会提早返回，所以 `renderOnline` 在 `renderHall`
  之后还会调一次 `pollMoveLog()` 兜底触发补拉；闸门（`logBusy` / `moveVersion` /
  `moveRetryAt`）都在 `ensureMoveLog` 里，静止帧只是几次比较。面板底部的
  「载入对局记录 / 继续载入（已载入 N 手）」是手动入口，**不受退避窗口限制**；拉齐后
  显示「已载入全部 N 手」并禁用。
- 拉记录不占用棋盘：写命令用 `ONLINE.moveBusy`（锁棋盘 / 认输按钮 / 落子入口），
  拉取用独立的 `ONLINE.logBusy`（只锁日志面板与「载入中…」文案）。否则每次对手落子
  触发的补拉都会把棋盘和认输静默禁用几秒。
- `stashMoveLog(room)` 是 **best-effort**：把累积结果写到当前房间投影上，让任何走
  `roomToMatchView` 的地方也能读到 `log / logNext / logTruncated`。主路径不依赖它——
  `updateRoomShell` / `syncBoard` 始终显式传参；房间对象每帧重建，写回只服务这一帧。

### 走子日志失败语义（与 Pass 3 门禁裁决一致）

| 失败 | 判据 | 处理 |
|---|---|---|
| 没有这个接口 | `unsupported_command` / 404 / 405 / 501 / 畸形信封且状态码是 404/405/501 的 `remote_protocol`（旧 authority 没有 `/moves`，回包是 text/plain 的 404） | 会话级 `markUnsupported("moves")`；面板「这间服务器还没有对局记录接口。」；之后不再请求（同会话其它房间按同一结论），退避窗口清零 |
| 无权读 | 403 / 409 | 只记本房 `ONLINE.moveDenied = room.id`；面板「这间房没有提供对局记录。」；**不**封全局能力，换房 / 换视角照常拉 |
| 瞬时 | 网络错误 / 5xx / 503 / 其它状态码的 `remote_protocol`（网关 502/503 的 HTML 页）/ `remote_error`（插件不认识的错误码） | 每版最多一次自动尝试 + 15s 退避 + 同游标续拉；不误报「没有接口」，不静默丢行 |

- 观战者与玩家走同一条读取路径（服务端按 `room.move.history` 准入），分页入口只按
  「不支持 / 本房被拒」收起；不能把权限问题写成「服务器没有这个接口」。
- 失败面回归：`web/tests/online-moves-failure.test.js`（假 DOM + 假 transport，逐条覆盖上表）。
  风暴闸门用变异探针验证过：删掉 `finally` 里的 `ONLINE.moveVersion = target`，
  「5xx：每版一次 + 退避」用例立刻变红。

### 房间聊天（双媒体词表）

- 行渲染复用对局聊天面板（`chat-panel.js` + `shared/kira-media.js`）：文本 / 图片 /
  表情包 / 语音、media-only 行、未读与「回到最新」都与本地对局页同一套。在线房间注入
  自己的 transport（轮询投影 + `room.chat` 命令 + `room.chat.history` 回填）和附件链路
  （`online-room.js::createRoomChatMedia`）；面板传 `storage: null`，在线页不写浏览器存储。
- 两套附件词表各走各的 URL 构造，绝不混用：
  - 房间 wire 形状 `{kind:"image"|"voice", mediaId}`（即 `roomToMatchView().chat[].media`
    的归一结果）→ 大厅公开地址 `/v1/lobby/media/{kind}/{id}`（只从 configured authority 拼）；
  - 本机归档形状 `{kind:"image"|"sticker"|"record", ref}` → 插件自己的
    `/api/plugin/kira-plugin-gamehub/chat-media/<sha256>`。
  `roomMediaEntries` 的判据是「**archive 优先**」：同一对象既带 `ref` 又带 `media_id` 时按
  本机归档处理（防未来混用；`ref` 非法时退回 wire 判据）。
- 「自己」按 `uid === 我的 identity_id` 判；房间聊天行没有数字 `seat`，所以**绝不**送进座位
  气泡增量器（那条链路只服务本机对局页的 `match.chat`）。
- 本机对局的 `agent_message` 与重连补拉优先按库内 `id` 归并。缺少 `id` 的纯附件帧只有同时
  提供 `sid` 和有效 `ts` 时才按会话、时间和附件内容识别重放；未入库且无时间戳的帧各自保留。

### 版本与门禁

- 在线相关现值：`app.css?v=k36`、`hub.js` / `match.js?v=k66`、`online-hub.js?v=k66`、
  `shared/online.js?v=k43`、`shared/online-core.js?v=k43`、`lobby-media.js?v=k43`、
  `shared/match-render.js?v=k20`、`chat-panel.js?v=k21`、`online-room.js?v=k10`。
- `web/tests/module-cache.test.js` 逐边校验 import 图：同一文件在同一页面只能有一种令牌，
  且 `match-render` / `online-room` / `chat-panel` / `shared/online.js` 各组必须带令牌并达到
  版本下限；`web/tests/asset-versions.test.js` 守 `app.css` 两页版本一致、两页入口版本一致，
  以及 `games/*` 目录模块的版本下限。
- 改渲染核心或聊天面板时，记得同时升引用它的页面令牌，否则浏览器会继续用旧模块
  （门禁会红）。

### 已知边界（不写成承诺）

- **长局正向分页**：超过 200 手时正向分页会停在最老的一页窗口，面板显示的是「已载入范围里
  最近的 12 手」，「最新」高亮指该窗口的最新一行，不保证是全局最后一手。两仓同病，本轮未修。
- **只读部署不拉记录**：分页入口隐藏，日志区是棋种空态文案（「还没有落子…」），
  不是「没有权限」的口径。
- **等待房 / 未开局**：没有记录可拉，日志区写「开局后这里会显示每一手。」。

## 相关文档

- [宿主适配与持久化](HOST_ADAPTER.md)
- [共享引擎校验](../README.md#shared-engine-maintenance)
