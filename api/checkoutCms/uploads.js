import crypto from "crypto";
import fs from "fs";
import path from "path";
import { uploadsDir } from "./paths.js";
const UPLOADS_DIR = uploadsDir;
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const ALLOWED_MIME_TYPES = /* @__PURE__ */ new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif"
]);
const MIME_EXTENSIONS = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif"
};
function ensureUploadsDir() {
  if (!fs.existsSync(UPLOADS_DIR)) {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  }
}
function isAllowedImageField(fieldKey, allowedKeys) {
  if (!fieldKey) {
    return false;
  }
  if (allowedKeys.has(fieldKey)) {
    return true;
  }
  return fieldKey.startsWith("fd.logo.") || fieldKey.startsWith("fd.hero.");
}
function saveUploadedImage(fieldKey, buffer, mimeType) {
  if (!ALLOWED_MIME_TYPES.has(mimeType)) {
    throw new Error("Unsupported image type. Use JPG, PNG, WEBP, or GIF.");
  }
  if (buffer.length > MAX_UPLOAD_BYTES) {
    throw new Error("Image must be 5 MB or smaller.");
  }
  ensureUploadsDir();
  const safeKey = fieldKey.replace(/[^a-zA-Z0-9._-]/g, "-");
  const extension = MIME_EXTENSIONS[mimeType] ?? ".bin";
  const filename = `${safeKey}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}${extension}`;
  const filepath = path.join(UPLOADS_DIR, filename);
  fs.writeFileSync(filepath, buffer);
  return `/api/media/${filename}`;
}
function saveUploadedDataUrl(dataUrl, folder = "Pages") {
  const match = String(dataUrl || "").match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!match) {
    throw new Error("Invalid image data. Expected a base64 data URL.");
  }
  const mimeType = match[1];
  const buffer = Buffer.from(match[2], "base64");
  const safeFolder = String(folder || "Pages").replace(/[^a-zA-Z0-9_-]/g, "") || "Pages";
  return saveUploadedImage(`${safeFolder}-img`, buffer, mimeType);
}
function resolveMediaPath(filename) {
  if (!filename || filename.includes("..") || filename.includes("/")) {
    return null;
  }
  const filepath = path.join(UPLOADS_DIR, filename);
  if (!fs.existsSync(filepath)) {
    return null;
  }
  return filepath;
}
function getMimeTypeForFile(filename) {
  const ext = path.extname(filename).toLowerCase();
  switch (ext) {
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".png":
      return "image/png";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    default:
      return "application/octet-stream";
  }
}
function removeMediaUrl(url) {
  if (!url.startsWith("/api/media/")) {
    return;
  }
  const filename = url.replace("/api/media/", "");
  const filepath = resolveMediaPath(filename);
  if (filepath && fs.existsSync(filepath)) {
    fs.unlinkSync(filepath);
  }
}
export {
  MAX_UPLOAD_BYTES,
  UPLOADS_DIR,
  ensureUploadsDir,
  getMimeTypeForFile,
  isAllowedImageField,
  removeMediaUrl,
  resolveMediaPath,
  saveUploadedDataUrl,
  saveUploadedImage
};
