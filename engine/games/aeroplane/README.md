# 飞行棋（Aeroplane Chess）引擎

移植自 SerenQi/rain-go `06e4b7515da709d3f5860ac37c4c3bddd00fce42`（MIT），与上游
`packages/engine/src/games/aeroplane.ts` / `aeroplane-board.ts` 逐条对齐。

| rain-go | 本目录 | 职责 |
| --- | --- | --- |
| `aeroplane.ts`（规则/视图/bot/文案） | `__init__.py` + `rules.py` + `bot.py` | `GameModule` 契约、纯 JSON state、宽松动作解析、中英文事件与局面文案、确定性 bot |
| `aeroplane-board.ts`（纯几何） | `board.py` | 15×15 格点、52 环线、四色起飞点/入口/飞线/跑道（前端 JS 独立实现，常量同源） |
| `engine/test/aeroplane.test.ts` | `tests/test_engine_aeroplane_rules.py` / `test_engine_aeroplane_bot.py` / `tests/golden/engine/aeroplane-*.json` | 逐条翻译 + 跨引擎 digest 对拍 |

## 状态与投影

- state 是纯 JSON：`rng`（骰子 RNG 状态，**永不进 view**）、`takeoff`（`[6]` 或
  `[5,6]`）、`colours`（2 人 `[0,2]`、3 人 `[0,1,2]`、4 人 `[0,1,2,3]`）、`toMove`、
  `phase`（`roll`/`choose`/`over` 状态机）、`planes`（每席 4 架进度：`-1` 机场、`0`
  起飞点、`1..52` 环线、`53..58` 跑道、`59` 终点）、`roll`/`rollBy`、`sixes`、
  `turn`/`events`/`prev`/`last`/`winner`。
- 棋色索引 `0` / `1` / `2` / `3` 依次显示为粉（Rose (pink)）、蓝（Azure (blue)）、
  金（Gold）、紫（Violet (purple)）。双人局用对角的粉、金；三人局依次用粉、蓝、金。
- `view` 复制 state 后显式删除 `rng`，追加 `you`、`players[]`（棋色/每架飞机
  `where/square/step/toGo`/到家数）与 `choices`（仅 `choose` 阶段非空；含
  `move/plane/kind/from/land/jump/fly/to/captures/bounce/home/sentBack`）。
- 动作解析照搬上游正则：`roll` 各同义词、`move|m|go|走|前进`、`launch|l|takeoff|
  take off|起飞|飞`、裸数字（`any`）、无编号动词唯一选择自动补号、`plane N`、
  `N 号`、`N 号飞机`。非法走子返回上游中文短句（`先掷骰子`/`要说是几号飞机`/
  `还没轮到你`）。
  **「飞」按上游源码归入 launch 动词组**（`飞 N` ≡ `launch N`）。
- RNG 只用 `engine/rng.py` 的 `random_int`（mulberry32 逐位等价），状态内回写，
  golden 与 rain-go 同 seed 可回放。
- `supports_levels = False`（骰子游戏无三档评分语义）；不提供 `ranked_moves`/
  `threat_summary`，辅助走 `assistance.py` 降级路径。
- `outcome_for_resign`：认输席以外座位共同获胜（2 人局与引擎默认一致：另一席胜、
  文案「认输」），绝不让 3/4 人局落到空 winners 的「和局」。

## Bot 刻意保持上游一致

- **`phase != "choose" or toMove != seat` 必须返回 `roll`**；只有 `choose` 阶段才
  遍历 `choices` 取 `botScore` 最大（严格 `>`，平局取靠前飞机）。写反会让 bot
  座位在选机阶段答 `roll` 被 `apply` 拒（先掷骰子），导致对局卡死。
- `botScore` 逐项对齐上游：三 6 罚回 `-from`（launch 得正分）、到家 +100000、
  撞子 +50000 + 1000×架数 + 进度和、脱离危险 +20000 + nowNear×500 + max(0,from)、
  launch +10000、fly +6000 > jump +5000、落点风险 -nextNear×3000 -
  (danger(to,12)-nextNear)×400、反弹 -800、推进最远离家飞机 +(59-max(0,from))×10。
  `danger(...,6)` 用于连掷判，`danger(...,12)` 用于落点风险；只统计身后未进跑道的
  对手飞机。bot 确定性、不读 RNG。

## 验证

```bash
../../.venv/bin/python -m pytest -q tests/test_engine_aeroplane_rules.py tests/test_engine_aeroplane_bot.py
../../.venv/bin/python -m pytest -q tests/test_engine_golden.py
../../.venv/bin/python scripts/engine_sync_check.py --check   # 两仓同步（manifest 需先 --update）
```

golden（`aeroplane-race`、`aeroplane-takeoff56`）由上游 TS 引擎在 Node
（type-stripping）下按同一 seed 与 bot 序列生成，Python 逐步 digest 对拍全部一致。
