# UNO 规则与来源

GameHub 使用独立实现的 108 张牌、2–4 席单局变体。每席起手七张，仅数字可以成为首张弃牌，座位 0 先手。抽到可出的牌可以立即打出，也可以结束回合留在手中。两人局的反转等同跳过。牌堆耗尽时，保留当前顶牌并重洗其他弃牌。

万能 +4 可诈出。下家可以接受罚抽四张并被跳过，或挑战：出牌者原手中有上一张牌的**有效颜色**（含万能牌）时，出牌者抽四张，挑战者保留回合；否则挑战者抽六张并被跳过。所选颜色不因挑战结果改变。打完最后一张牌立即结束，不再结算其罚抽。只记录剩一张的公开提示，不设漏喊罚牌、叠加罚抽或多局计分。

- [RLCard UNO](https://github.com/datamllab/rlcard/tree/d7d0a957baf4cc7225a50522adb0164bf130a9d0/rlcard/games/uno)（MIT，见 `LICENSE.rlcard`）：参考牌组、发牌、匹配与功能牌效果；不沿用起手功能牌结算、强制打出抽到的牌、+4 仅作最后手段、将顶牌一起洗回或仅支持两人的结算。
- [UNO-Arena](https://github.com/JohnneyQin/UNO-Arena/blob/f61bd2527d175f80d2777822ec46b8203febafc9/Game/UNO.py)（MIT）：仅参考挑战结果和回合顺序，未复制代码。与该实现不同，本变体的万能牌在挑战时算作匹配任意色。
- [Mattel 经典规则说明](https://service.mattel.com/instruction_sheets/B0001-Eng.pdf)：参考同色判据及典型的 +4 罚抽结果；本变体并非其完整规则复刻。
