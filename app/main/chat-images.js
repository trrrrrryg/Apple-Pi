import { createHash } from "node:crypto";

export const historyImages = Symbol("historyImages");
const extensions = new Map([["image/png", "png"], ["image/jpeg", "jpg"], ["image/gif", "gif"], ["image/webp", "webp"]]);
const maxBytes = 10 * 1024 * 1024;
const imageIds = new WeakMap();

// Several thumbnails in the same viewport may request one unopened session.
// Share only in-flight reads so the next request observes changes on disk.
export function createImageHistoryReader() {
  const pending = new Map();
  return (file, read) => {
    if (!pending.has(file)) {
      pending.set(file, Promise.resolve().then(() => read(file)).finally(() => pending.delete(file)));
    }
    return pending.get(file);
  };
}

function validData(image) {
  return image && extensions.has(image.mimeType) && typeof image.data === "string" && image.data.length > 0 && image.data.length <= Math.ceil(maxBytes / 3) * 4;
}

function imageId(image) {
  const cached = imageIds.get(image);
  if (cached?.data === image.data) return cached.id;
  const id = createHash("sha256").update(image.data).digest("hex");
  imageIds.set(image, { data: image.data, id });
  return id;
}

export function imageReferences(row) {
  const images = row[historyImages]?.filter(validData).map(image => ({ id: imageId(image), mimeType: image.mimeType }));
  return images?.length ? { ...row, images } : row;
}

export function findHistoryImage(history, id) {
  if (!/^[a-f0-9]{64}$/.test(id || "")) throw new Error("无效的图片标识");
  for (const row of history || []) {
    for (const image of row[historyImages] || []) {
      if (validData(image) && imageId(image) === id) return `data:${image.mimeType};base64,${image.data}`;
    }
  }
  return null;
}

export function parseChatImage(dataUrl) {
  if (typeof dataUrl !== "string" || dataUrl.length > Math.ceil(maxBytes / 3) * 4 + 40) throw new Error("图片数据无效或超过 10 MB");
  const match = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!match || !match[2]) throw new Error("不支持的图片格式或无效数据");
  const buffer = Buffer.from(match[2], "base64");
  if (!buffer.length || buffer.length > maxBytes || buffer.toString("base64") !== match[2]) throw new Error("图片数据无效或超过 10 MB");
  const mimeType = match[1];
  const valid = mimeType === "image/png" ? buffer.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
    : mimeType === "image/jpeg" ? buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff
    : mimeType === "image/gif" ? ["GIF87a", "GIF89a"].includes(buffer.subarray(0, 6).toString("ascii"))
    : buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP";
  if (!valid) throw new Error("图片内容与格式不匹配");
  return { buffer, mimeType, extension: extensions.get(mimeType) };
}
