import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createImageHistoryReader, findHistoryImage, parseChatImage } from "../main/chat-images.js";
import { historyFromMessages, historyFromSessionEvents } from "../main/session-history.js";
import { historyPage } from "../main/history-page.js";

const data = Buffer.from("89504e470d0a1a0a11223344", "hex").toString("base64");
const image = { type: "image", mimeType: "image/png", data };
const id = createHash("sha256").update(data).digest("hex");

test("concurrent thumbnails share one read without retaining stale history", async () => {
  const read = createImageHistoryReader();
  let count = 0;
  const load = async () => ++count;
  assert.deepEqual(await Promise.all([read("a", load), read("a", load), read("b", load)]), [1, 1, 2]);
  assert.equal(await read("a", load), 3);
});

test("literal file examples survive removal of the appended image marker", () => {
  const text = '保留 <file name="demo.png"></file>\n<file name="example.png"></file>';
  const [row] = historyFromMessages([{role:"user",content:[
    {type:"text", text:text + '\n\n<file name="screenshot.png"></file>'}, image,
  ]}]);
  assert.equal(row.text, text);
});

test("history hides image placeholders and only exposes references on pages", () => {
  const messages = [
    { role: "user", content: [{ type: "text", text: 'hello\n<file name="photo.png"></file>\n<file name="notes.txt">text</file>' }, image] },
    { role: "user", content: [{ type: "text", text: '<file name="photo.png"></file>' }, image] },
  ];
  for (const history of [historyFromMessages(messages), historyFromSessionEvents(messages.map(message => ({ type: "message", message })))]) {
    assert.equal(history[0].text, 'hello\n\n<file name="notes.txt">text</file>');
    assert.equal(history[1].text, "");
    assert.ok(!JSON.stringify(history).includes(data));
    assert.deepEqual(historyPage("s", history).messages[1].images, [{ id, mimeType: "image/png" }]);
    assert.equal(findHistoryImage(history, id), `data:image/png;base64,${data}`);
    assert.equal(findHistoryImage(history, "0".repeat(64)), null);
    assert.throws(() => findHistoryImage(history, "bad"), /标识/);
  }
});

test("image validation checks size, encoding, MIME and content", () => {
  assert.equal(parseChatImage(`data:image/png;base64,${data}`).extension, "png");
  for (const invalid of [`data:image/jpeg;base64,${data}`, `data:image/svg+xml;base64,${data}`, "data:image/png;base64,AAAA!", "data:image/png;base64,", `data:image/png;base64,${"A".repeat(14 * 1024 * 1024)}`]) {
    assert.throws(() => parseChatImage(invalid));
  }
});

test("assistant and toolResult image blocks persist safely as references in history", () => {
  const messages = [
    { role: "user", content: "生成一张海报" },
    { role: "toolResult", toolCallId: "t1", toolName: "mcp_imagen_generate", content: [{ type: "text", text: "ok" }, image] },
    { role: "assistant", content: [{ type: "text", text: "这是成图" }, image] },
  ];
  for (const history of [historyFromMessages(messages), historyFromSessionEvents(messages.map(message => ({ type: "message", message })))]) {
    assert.ok(!JSON.stringify(history).includes(data));
    const page = historyPage("s2", history).messages;
    assert.equal(page[1].role, "toolResult");
    assert.deepEqual(page[1].images, [{ id, mimeType: "image/png" }]);
    assert.equal(page[2].role, "assistant");
    assert.deepEqual(page[2].images, [{ id, mimeType: "image/png" }]);
    assert.equal(findHistoryImage(history, id), `data:image/png;base64,${data}`);
  }

  // Image-only assistant message must still emit a row
  const onlyImg = historyFromMessages([{ role: "assistant", content: [image] }]);
  assert.equal(onlyImg.length, 1);
  assert.equal(onlyImg[0].role, "assistant");
  assert.deepEqual(historyPage("s3", onlyImg).messages[0].images, [{ id, mimeType: "image/png" }]);
});
