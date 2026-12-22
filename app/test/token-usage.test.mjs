import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getTokenUsage, recordBotUsage } from "../main/token-usage.js";

test("aggregates copied entries, unknown prices, bad lines and bot usage", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "usage-"));
  try {
    const stamp = new Date().toISOString();
    const entry = JSON.stringify({type:"message", id:"1", timestamp:stamp, message:{role:"assistant", usage:{input:3, output:2, cacheRead:4, cost:{total:0}}}});
    const priced = JSON.stringify({type:"message", id:"2", timestamp:stamp, message:{role:"assistant", usage:{totalTokens:10, cost:{total:0.25}}}});
    await writeFile(path.join(root,"a.jsonl"), `${entry}\n${priced}\ninvalid\n`);
    await writeFile(path.join(root,"b.jsonl"), `${entry}\n`);
    await recordBotUsage(root, {totalTokens:7, cost:{total:0}});
    const result = await getTokenUsage(root);
    assert.equal(result.partial, true);
    assert.deepEqual({...result.days[0], date:"date"}, {date:"date",tokens:26,cost:0.25,priced:1,calls:3});
  } finally { await rm(root,{recursive:true,force:true}); }
});

test("missing directory is empty and malformed usage is partial", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "usage-"));
  try {
    assert.deepEqual(await getTokenUsage(path.join(root,"missing")), {days:[],partial:false});
    await writeFile(path.join(root,"a.jsonl"), JSON.stringify({type:"message",timestamp:new Date().toISOString(),message:{role:"assistant"}}));
    assert.deepEqual(await getTokenUsage(root), {days:[],partial:true});
  } finally { await rm(root,{recursive:true,force:true}); }
});
