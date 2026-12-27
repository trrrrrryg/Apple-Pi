import test from "node:test";
import assert from "node:assert/strict";
import {
  isLocalImageRef,
  isInternalScreenshotTool,
  extractImagePathsFromTool,
  toLocalFileUrl,
} from "../renderer/reply-media.js";
import { createProseRenderer, replyImageKind } from "../renderer/reply-prose.js";

test("isLocalImageRef accepts safe local raster paths and rejects remote or unsafe refs", () => {
  for (const ref of [
    "poster.png",
    "generated/cyber-night-16x9.png",
    "output/海报 图1.webp",
    "D:\\projects\\demo\\out\\result.jpg",
    "C:/Users/demo/图.avif",
  ]) {
    assert.equal(isLocalImageRef(ref), true, `expected valid local image: ${ref}`);
    assert.equal(replyImageKind(ref), "local-image");
  }
  for (const bad of [
    "",
    "https://example.org/a.jpg",
    "http://example.org/b.png",
    "data:image/png;base64,AAAA",
    "javascript:alert(1).png",
    "file:///C:/a.png",
    "blob:https://example.org/123.png",
    "\\\\server\\share\\a.png",
    "//server/share/a.png",
    "vector.svg",
    "tool.exe",
    "bad\npath.png",
    "bad*name.png",
  ]) {
    assert.equal(isLocalImageRef(bad), false, `expected rejected ref: ${bad}`);
    assert.equal(replyImageKind(bad), null);
  }
});

test("isInternalScreenshotTool filters only cua_ and browser_ automation tools", () => {
  assert.equal(isInternalScreenshotTool("cua_screenshot"), true);
  assert.equal(isInternalScreenshotTool("browser_screenshot"), true);
  assert.equal(isInternalScreenshotTool("CUA_click"), true);
  assert.equal(isInternalScreenshotTool("mcp_imagen_generate"), false);
  assert.equal(isInternalScreenshotTool("bash"), false);
  assert.equal(isInternalScreenshotTool("write"), false);
});

test("extractImagePathsFromTool extracts local image paths and skips read/internal tools and URLs", () => {
  assert.deepEqual(extractImagePathsFromTool("read", { path: "a.png" }, "loaded a.png"), []);
  assert.deepEqual(extractImagePathsFromTool("cua_screenshot", {}, "saved shot.png"), []);
  assert.deepEqual(extractImagePathsFromTool("browser_screenshot", {}, "saved shot.png"), []);

  const extracted = extractImagePathsFromTool(
    "mcp_imagen_generate",
    { outputPath: "generated/hero.png" },
    '已生成图片："D:\\out\\海报 1.webp" 以及 generated/alt.jpg，忽略 https://example.org/remote.png 与 GENERATED/HERO.PNG',
  );
  assert.deepEqual(extracted, [
    "generated/hero.png",
    "D:\\out\\海报 1.webp",
    "generated/alt.jpg",
  ]);
});

test("toLocalFileUrl properly encodes Windows paths with spaces, Chinese and special chars", () => {
  assert.equal(
    toLocalFileUrl("D:\\dir\\海报 #1%2?.png"),
    "file:///D:/dir/%E6%B5%B7%E6%8A%A5%20%231%252%3F.png",
  );
  assert.equal(toLocalFileUrl("relative/a.png"), "");
});

test("createProseRenderer groups local image paragraphs and keeps remote/HTML images literal", () => {
  const prevDoc = globalThis.document;
  const makeEl = (tag) => {
    const el = {
      tagName: tag.toUpperCase(),
      className: "",
      dataset: {},
      children: [],
      textParts: [],
      attributes: {},
      append(...nodes) {
        for (const n of nodes) {
          if (typeof n === "string") this.textParts.push(n);
          else this.children.push(n);
        }
      },
      setAttribute(k, v) { this.attributes[k] = v; },
      addEventListener() {},
      get textContent() {
        return this.textParts.join("") + this.children.map((c) => c.textContent).join("");
      },
    };
    return el;
  };
  globalThis.document = { createElement: makeEl };
  try {
    const renderedImages = [];
    const render = createProseRenderer({
      appendImage: (parent, info) => {
        renderedImages.push({ parentClass: parent.className, count: parent.dataset.count, ...info });
      },
    });
    const host = makeEl("div");
    const md = [
      "![主视觉](generated/hero.png)",
      "",
      "![备选一](generated/a.webp) ![备选二](generated/b.jpg)",
      "",
      "![外链](https://example.org/a.jpg)",
      "",
      '<img src=x onerror="window.unsafe=true">',
    ].join("\n");
    render(host, md);

    assert.equal(renderedImages.length, 3);
    assert.equal(renderedImages[0].ref, "generated/hero.png");
    assert.equal(renderedImages[0].count, "1");
    assert.equal(renderedImages[1].ref, "generated/a.webp");
    assert.equal(renderedImages[1].count, "2");
    assert.equal(renderedImages[2].ref, "generated/b.jpg");
    assert.equal(renderedImages[2].count, "2");

    const literal = host.textContent;
    assert.ok(literal.includes("![外链](https://example.org/a.jpg)"));
    assert.ok(literal.includes("<img src=x"));
  } finally {
    globalThis.document = prevDoc;
  }
});
