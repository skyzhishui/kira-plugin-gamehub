# 黑白棋素材

本目录当前不含任何图片素材：黑白棋的大厅封面由 `games/registry.js` 的候选链
（`./games/reversi/assets/card-reversi.png|svg` → `./assets/card-reversi.png`）
探测，全部缺失时卡片自动留一块柔和牌面占位（不塌卡、不手画 SVG 冒充正式素材）。

本目录不包含角色插画。对局页按座位身份选择插件陪练头像或宿主人设头像，无头像时显示名字首字。棋盘由 `games/reversi/board.js` 在 canvas 上绘制，不依赖位图。
