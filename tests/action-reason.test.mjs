// Whether the model's reason for an action is shown on its card: only when it says more than the card does.
import assert from "node:assert/strict";
import test from "node:test";
import { reasonAddsTo } from "../src/ui/components/actionReason.ts";

test("a reason that restates the card is left out, in English and in Chinese, where each character counts as a word", () => {
  const shown = 'Set key "Insights admin" max concurrency to 3 Max concurrent requests No cap 3';
  assert.equal(reasonAddsTo("Set Insights admin max concurrency to 3", shown), false);
  assert.equal(
    reasonAddsTo(
      "\u5c06 Insights admin \u7684\u6700\u5927\u5e76\u53d1\u8bbe\u4e3a 3",
      "\u8c03\u6574 Key\u300cInsights admin\u300d\u5e76\u53d1\u4e0a\u9650\u4e3a 3 \u6700\u5927\u5e76\u53d1 \u4e0d\u9650 3",
    ),
    false,
  );
  assert.equal(reasonAddsTo("", shown), false);
  assert.equal(reasonAddsTo(undefined, shown), false);
});

test("a reason that gives a cause the card does not is shown", () => {
  assert.equal(
    reasonAddsTo(
      "Its daily spend has been climbing; cap it at $10 so one runaway job cannot burn the budget.",
      'Add day limit $10 for key "Insights admin" Daily spend limit None $10',
    ),
    true,
  );
  assert.equal(
    reasonAddsTo(
      "\u65e5\u82b1\u8d39\u4e00\u76f4\u5728\u6da8\uff0c\u8bbe $10 \u65e5\u4e0a\u9650\uff0c\u907f\u514d\u5931\u63a7\u4efb\u52a1\u70e7\u5149\u9884\u7b97\u3002",
      "\u4e3a Key\u300cInsights admin\u300d\u65b0\u589e day \u9650\u989d $10 \u65e5\u82b1\u8d39\u4e0a\u9650 \u65e0 $10",
    ),
    true,
  );
});
