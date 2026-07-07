/**
 * Image handler: bridges Feishu image resources <-> local buffers.
 *
 * - Upload local/base64 images to Feishu (avatars, result images) — §16
 * - Download Feishu images to base64 data URLs for the agent — §15
 * - Validate uploads (format/size) — §19
 *
 * Agent-agnostic.
 */

const fs = require("fs");
const path = require("path");
const { IMAGE_FORMATS, MAX_IMAGE_SIZE } = require("../shared/constants");

class ImageHandler {
  constructor(feishuClient, logger, tweakDataDir) {
    this.client = feishuClient;
    this.logger = logger;
    this.tmpDir = path.join(tweakDataDir, "tmp-images");
    this._ensureTmpDir();
  }

  _ensureTmpDir() {
    try {
      if (!fs.existsSync(this.tmpDir)) fs.mkdirSync(this.tmpDir, { recursive: true });
    } catch {
      /* best-effort */
    }
  }

  validateImage(buffer, mimeType) {
    if (!IMAGE_FORMATS.includes(mimeType)) return { valid: false, error: "format" };
    if (buffer && buffer.length > MAX_IMAGE_SIZE) return { valid: false, error: "size" };
    return { valid: true };
  }

  async uploadImage(buffer, imageName, imageType = "message") {
    const res = await this.client.uploadImage(buffer, imageName, imageType);
    return res?.image_key;
  }

  async uploadImageFromBase64(dataBase64, imageName, imageType = "avatar") {
    return this.uploadImage(Buffer.from(dataBase64, "base64"), imageName, imageType);
  }

  /** Resolve a Feishu image_key to a data URL the agent can consume. */
  async resolveImage(imageKey, messageId) {
    if (!imageKey) throw new Error("imageKey is required");
    const buffer = await this.client.downloadImageByKey(imageKey, messageId);
    const dataUrl = `data:image/png;base64,${buffer.toString("base64")}`;
    return { type: "image", dataUrl };
  }

  readLocalImage(filepath) {
    try {
      return fs.readFileSync(filepath);
    } catch {
      return null;
    }
  }

  cleanupTmpImages() {
    try {
      const files = fs.readdirSync(this.tmpDir);
      const now = Date.now();
      for (const file of files) {
        const filepath = path.join(this.tmpDir, file);
        const stat = fs.statSync(filepath);
        if (now - stat.mtimeMs > 3600000) fs.unlinkSync(filepath);
      }
    } catch {
      /* best-effort */
    }
  }
}

module.exports = { ImageHandler };
