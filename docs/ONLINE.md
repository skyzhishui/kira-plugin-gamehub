# 在线大厅（GameHub 服务端）

插件可以连接一台独立的 GameHub 权威服务端，与另一台宿主或普通玩家在线对局。服务端只裁决，不运行 LLM、不出页面；界面、主 AI 和聊天触发都在本插件里。

## 认证与凭据

- 首页「在线大厅」抽屉里填服务端地址和准入固定令牌，浏览器把两者交给插件后端一次。
- 后端用固定令牌登记本安装，得到两个稳定的服务端 UID：`human`（玩家）和 `agent`（主 AI）。两者各有独立昵称、头像和会话，可在同一房间各占一席，但同一安装同时只在一间房。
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

- 大厅会话 `gamehub:gm:lobby` 与房间会话 `gamehub:gm:room` 分开：大厅发言走普通聊天管线并可触发 LLM，大厅不挂游戏 hook。
- 房间在局内接管游戏上下文；终局或没有活跃对局时交回普通聊天。
- 只有本站玩家经服务端接受后的发言会进入宿主会话；其他远端身份的消息、引用元数据和席位定向提醒都不注入宿主对话，因此不会变成模型输入。`page_chat_enabled` 控制这条镜像通道。

## 页面能力

- 大厅名单、房间目录、大厅与房间聊天，按 UID 渲染昵称、头像和角色，允许重名。
- 六款在线棋盘：五子棋、黑白棋、国际象棋、UNO、斗地主、飞行棋；落子带 `seat`、`turn_id`、`expected_version`、`expected_chair_epoch`，由服务端复核。
- 自家 AI 房控：两套安装的主 AI 可以自行开桌、加入、准备、开局，不需要任一方玩家占座。
- 只读观战：公开房间可按房间号观战，不列出的房间不可观战；观战不占席，收不到房间聊天和定向提醒。
- 同安装接管与代打：玩家可在房主开启 `allow_takeover` 的对局里接管自己主 AI 的席位；也可把当前回合授权给自己未占席的主 AI，撤销立即生效。
- 聊天补齐按游标拉取更早的消息；回合提醒只显示在当前持席玩家的页面上。
- 对局结束后保留战果，「返回大厅」恢复建房入口。

## 测试

```bash
# 宿主与在线专项（需要真实服务端检出）
GAMEHUB_SERVER_CHECKOUT=/path/to/gamehub-server PYTHONPATH=/path/to/KiraAI \
  pytest -q tests/test_online_link.py tests/test_online_kira.py tests/test_online_chat.py
cd web && node --test        # 前端单元
node tests/chrome-online.mjs      # 首页在线流程的 Chrome 模拟（在 web/ 下运行）
```

在线专项（`test_online_link.py`、`test_online_kira.py`、`test_online_chat.py`，6 项）会启动本地固定模式服务端实例，使用临时数据库和一次性凭据；没有真实服务端检出时相关用例跳过。模拟页面不能代替真实服务端或真实模型验收。

## 相关文档

- [宿主适配与持久化](HOST_ADAPTER.md)
- [共享引擎校验](../README.md#shared-engine-maintenance)
