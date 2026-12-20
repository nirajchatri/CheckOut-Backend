import fs from "fs";
import {
  createEmptyCmsContent,
  DEFAULT_FD_RATES,
  DEFAULT_SECTION_ORDER,
  DEFAULT_SECTION_VISIBILITY,
  mergeFdRates,
  mergeSectionOrder
} from "./content/cmsDefaults.js";
import { decryptPayload, encryptPayload } from "./crypto.js";
import { contentFile, dataDir } from "./paths.js";
const DATA_DIR = dataDir;
const CONTENT_FILE = contentFile;
function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}
function readContentFromFile() {
  ensureDataDir();
  if (!fs.existsSync(CONTENT_FILE)) {
    return {
      content: createEmptyCmsContent(),
      fdRates: mergeFdRates(DEFAULT_FD_RATES),
      sections: { ...DEFAULT_SECTION_VISIBILITY },
      sectionOrder: [...DEFAULT_SECTION_ORDER],
      updatedAt: (/* @__PURE__ */ new Date()).toISOString()
    };
  }
  const encrypted = fs.readFileSync(CONTENT_FILE, "utf8");
  const parsed = decryptPayload(encrypted);
  return {
    content: { ...createEmptyCmsContent(), ...parsed.content ?? {} },
    fdRates: mergeFdRates(parsed.fdRates),
    sections: { ...DEFAULT_SECTION_VISIBILITY, ...parsed.sections ?? {} },
    sectionOrder: mergeSectionOrder(parsed.sectionOrder),
    updatedAt: parsed.updatedAt ?? (/* @__PURE__ */ new Date()).toISOString()
  };
}
function writeContentToFile(data) {
  ensureDataDir();
  const encrypted = encryptPayload(data);
  fs.writeFileSync(CONTENT_FILE, encrypted, "utf8");
}
export {
  readContentFromFile,
  writeContentToFile
};
