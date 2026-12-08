import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MemoryStore } from "./store";
import { createMemoryTool } from "../tools/memory-tools";

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mem-"));
  return { dir, store: new MemoryStore(dir) };
}
const mem = (dir: string) => path.join(dir, ".memory");
const trash = (dir: string) => fs.readdirSync(path.join(mem(dir), ".trash"));
const index = (dir: string) =>
  fs.readFileSync(path.join(mem(dir), "MEMORY.md"), "utf8");

test("delete 软删除：移入回收站并移除索引", () => {
  const { dir, store } = tmpStore();
  const f = store.save({ name: "a", description: "d", type: "project", content: "x" });
  assert.equal(store.delete(f), true);
  assert.equal(fs.existsSync(path.join(mem(dir), f)), false);
  assert.equal(trash(dir).length, 1);
  assert.ok(!index(dir).includes(f));
});

test("save 同 name 改 type：旧文件进回收站，索引一行", () => {
  const { dir, store } = tmpStore();
  store.save({ name: "a", description: "d", type: "feedback", content: "x" });
  store.save({ name: "a", description: "d2", type: "project", content: "y" });
  assert.deepEqual(store.list().map((e) => path.basename(e.filePath)), ["project_a.md"]);
  assert.equal(trash(dir).length, 1);
  assert.equal(index(dir).split("\n").filter((l) => l.includes("(")).length, 1);
});

test("save 同 name 同 type：覆盖，无回收站", () => {
  const { dir, store } = tmpStore();
  store.save({ name: "a", description: "d", type: "project", content: "x" });
  store.save({ name: "a", description: "d", type: "project", content: "y" });
  assert.equal(store.list().length, 1);
  assert.equal(fs.existsSync(path.join(mem(dir), ".trash")), false);
});

test("复现原 bug：delete 刚 save 的文件被拒绝", async () => {
  const { store } = tmpStore();
  store.save({ name: "api-style", description: "d", type: "feedback", content: "x" });
  store.save({ name: "api-style", description: "d", type: "project", content: "x" });
  const tool = createMemoryTool(store);
  const r = await tool.execute({
    action: "save", name: "api-style", description: "m", type: "project", content: "merged",
  } as any);
  assert.match(String(r), /project_api-style\.md/);
  const d = await tool.execute({ action: "delete", filename: "project_api-style.md" } as any);
  assert.match(String(d), /拒绝/);
  assert.equal(store.list().length, 1);
  assert.equal(store.list()[0].content, "merged");
});
