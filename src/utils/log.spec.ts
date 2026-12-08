import { test } from "node:test";
import assert from "node:assert/strict";
import { fmtInput, fmtResult } from "./log";

test("fmtInput 截断长值并折叠换行", () => {
  const s = fmtInput({ action: "save", content: "a\nb" + "x".repeat(200) }, 20);
  assert.match(s, /^action=save content=a ↵ b/);
  assert.match(s, /共 \d+ 字/);
});

test("fmtResult 折叠为单行", () => {
  assert.equal(fmtResult("a\n\nb"), "a ↵ b");
});
