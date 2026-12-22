import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { createHash } from "node:crypto";

// Keep the ledger out of the task recovery scanner's *.jsonl list.
const botFile = "bot-usage.ndjson";
export async function recordBotUsage(root, usage) {
  const safe = {};
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"]) {
    if (Number.isFinite(usage?.[key]) && usage[key] >= 0) safe[key] = usage[key];
  }
  if (Number.isFinite(usage?.cost?.total) && usage.cost.total >= 0) safe.cost = { total: usage.cost.total };
  await fs.mkdir(root, { recursive: true });
  await fs.appendFile(path.join(root, botFile), JSON.stringify({ type: "bot_usage", timestamp: new Date().toISOString(), usage: safe }) + "\n");
}

export async function getTokenUsage(root) {
  const days = new Map(), seen = new Set();
  let partial = false;
  async function walk(dir) {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); }
    catch (error) { if (error.code !== "ENOENT") partial = true; return; }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile() && entry.name === botFile && dir === root) await scan(file, true);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".jsonl")) await scan(file, false);
    }
  }
  async function scan(file, bot) {
    try {
      const lines = readline.createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
      for await (const line of lines) {
        if (!line.trim()) continue;
        let entry;
        try { entry = JSON.parse(line); } catch { partial = true; continue; }
        const message = bot && entry.type === "bot_usage" ? { role: "assistant", usage: entry.usage } : entry.type === "message" ? entry.message : null;
        if (message?.role !== "assistant") continue;
        if (!bot) {
          const fingerprint = createHash("sha256").update(line).digest("hex");
          if (seen.has(fingerprint)) continue;
          seen.add(fingerprint);
        }
        const timestamp = new Date(entry.timestamp ?? message.timestamp);
        if (!Number.isFinite(timestamp.getTime())) { partial = true; continue; }
        const usage = message.usage;
        const valid = n => Number.isFinite(n) && n >= 0;
        let tokens = usage?.totalTokens;
        if (!valid(tokens)) {
          if (valid(usage?.input) && valid(usage?.output) && [usage.cacheRead, usage.cacheWrite].every(n => n == null || valid(n))) tokens = usage.input + usage.output + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
          else { partial = true; continue; }
        }
        const date = `${timestamp.getFullYear()}-${String(timestamp.getMonth() + 1).padStart(2, "0")}-${String(timestamp.getDate()).padStart(2, "0")}`;
        const day = days.get(date) ?? { date, tokens: 0, cost: 0, priced: 0, calls: 0 };
        day.tokens += tokens; day.calls++;
        if (valid(usage?.cost?.total) && usage.cost.total > 0) { day.cost += usage.cost.total; day.priced++; }
        days.set(date, day);
      }
    } catch { partial = true; }
  }
  await walk(root);
  return { days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)), partial };
}
