# 国际象棋（Chess）引擎

移植自 SerenQi/rain-go，固定版本 `06e4b7515da709d3f5860ac37c4c3bddd00fce42`，授权见 [LICENSE.rain-go](LICENSE.rain-go)。

| rain-go (`packages/engine/src/games/`) | 本目录 | 职责 |
| --- | --- | --- |
| `chess.ts` | `__init__.py` | `GameModule`、白方座位 0、SAN 日志、纯文本快照与显式视图 |
| `chess-rules.ts`（以及 `chess.ts` 的状态更新） | `rules.py` | FEN、UCI/SAN、合法性、不可变的状态更新和终局判定 |
| `chess-bot.ts` | `bot.py` | 确定性 bot、分档辅助排名和局面缓存 |

## 状态与投影

- 棋盘沿用 FEN 顺序：`board[0]` 是 a8，`board[63]` 是 h1；大写是白子，小写是黑子，`.` 是空格。开局不依赖 seed。
- 持久化状态是纯 JSON。`history` 非空，只保存上次吃子或兵动以来的重复局面键；键的过路兵字段只在可合法吃过路兵时包含坐标。未终局时无 `result` 键，首步前无 `last` 键。
- 终局优先判将死／逼和，然后按子力不足、五十步、三次重复的顺序判和。五十步与三次重复按上游的自动终局语义处理。
- 视图用显式字段，不含 `history`；`over` 为 GameHub 追加的布尔值。聊天快照只报告事实，规则 bot 的排名由通用辅助层按等级提供，不进入快照或 `describe`，也不提供媒体输入。

## Bot 刻意差异

- 沿用上游 `repeats()` 的局面键：过路兵字段固定为 `-`。这和规则用的 `rep_key()` 有意不同，不能替换。
- 达到五十步和棋阈值的着法若同时将死，bot 遵循规则优先判将死，不按和棋计 0 分。这一边界行为有意不同于 rain-go；`CHESS_BOT_PARITY=1` 只切换搜索预算，不恢复上游行为。
- `chess_rank()` 是 Python 扩展：只使用最后一次完成的迭代。非最佳分可能是搜索上界，并非精确评价。`bot.py` 的进程内缓存最多 32 个局面，bot 与排名共用，持久化中不保存搜索结果。
- 默认运行预算比上游低；`CHESS_BOT_PARITY=1` 使用上游累计节点预算，供 golden 着法对拍。两种模式可能选出不同的合法着法。预算常量见 `bot.py`，不要把对拍模式的计时当成运行时延迟。

## 验证

在插件根目录用宿主虚拟环境执行：

```bash
../../.venv/bin/python -m pytest tests/test_engine_chess_rules.py tests/test_engine_chess_bot.py
../../.venv/bin/python -m pytest tests/test_engine_chess_module.py
../../.venv/bin/python -m pytest tests/test_chess_integration.py tests/test_chess_capability.py
../../.venv/bin/python -m pytest tests/test_engine_golden.py
../../.venv/bin/python scripts/engine_sync_check.py --check
```

逐层验证规则 perft 与解析文案、对拍着法（`CHESS_BOT_PARITY=1`）与运行预算、模块接线、主助手/陪练集成、完整棋谱回放和两仓清单。模块接线通过不代表跨仓同步或计时达标。
