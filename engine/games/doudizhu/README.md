# 斗地主规则实现边界

基线：SerenQi/rain-go `06e4b75` 的 doudizhu / doudizhu-cards / doudizhu-bot。
原项目 MIT 授权见相邻 `LICENSE.rain-go`。

## 当前规则与边界

- 叫分制、重发、17×3+3底牌、14种牌型、两过清圈、春天/反春与1/3/6局积分。
- `rng` 使用 mulberry32。动作记录包含公开出牌文本与已打出的牌，不包含私有手牌。
- 默认1局（原项目3局），开局可选1/3/6局。
- 规则 bot 的叫分阈值和防重发策略源自原项目；出牌使用本插件的非透视启发式，不保证逐步选牌一致。
- 视图按白名单投影，不公开 `rng` 或完整手牌表；观战视图的 `hand`、`hints` 和 `legalBids` 为空。
- 模块只管规则；席位驱动与授权由 `modes.py`、`room.py` 和 `director.py` 管理。
- 叫分阶段未定地主时，认输者之外的两席获胜。定地主后按阵营裁决：地主认输则两名农民获胜，农民认输则地主获胜。

## 移植记录（历史）

初次移植时与 rain-go TypeScript 基线比对了4个种子的完整动作轨迹（95步），
以及25个种子自动对局中采样的852个出牌局面（逐项比对合法动作集合）。
这是当时的比对记录，不是下面回归命令会重新运行的跨语言测试，也不代表 bot 棋力相同。

## 验证入口

在 KiraAI 插件根目录运行：

```bash
python -m pytest -q tests/test_engine_doudizhu.py tests/test_engine_golden.py tests/test_web_api.py
```

详见[引擎回放用例](../../../tests/golden/engine/README.md)。
规则全自动对局不是对真实模型出牌、手机浏览器或实际语音播放的验收。
