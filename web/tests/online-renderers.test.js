import assert from "node:assert/strict";
import test from "node:test";
import { moduleUrls } from "../games/registry.js";
import { BOARD_KINDS } from "../shared/online.js";

test("在线大厅的六个棋种全部登记在渲染器 registry", () => {
  assert.deepEqual(BOARD_KINDS, ["gomoku", "reversi", "chess", "uno", "doudizhu", "aeroplane"]);
  for (const kind of BOARD_KINDS) {
    assert.ok(moduleUrls(kind).length, `${kind} 必须有可加载模块地址`);
  }
});
