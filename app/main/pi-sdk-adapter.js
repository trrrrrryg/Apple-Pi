import { fileURLToPath } from "node:url";
import * as sdk from "@earendil-works/pi-coding-agent";

// Resolve relative to actual package entries (including hoisted installations).
export const PI_MODEL_DATA_DIR = fileURLToPath(new URL("./providers/data/", import.meta.resolve("@earendil-works/pi-ai")));

async function resolveAuthStorage() {
  if (typeof sdk.AuthStorage?.create === "function") return sdk.AuthStorage;
  try {
    const entry = import.meta.resolve("@earendil-works/pi-coding-agent");
    const { AuthStorage } = await import(new URL("./core/auth-storage.js", entry).href);
    if (typeof AuthStorage?.create !== "function") throw new Error("Missing AuthStorage.create");
    return AuthStorage;
  } catch (cause) {
    throw new Error(`Pi SDK ${sdk.VERSION ?? ""} 的凭据存储接口不兼容，请核对依赖版本。`, { cause });
  }
}

export const AuthStorage = await resolveAuthStorage();
