import fs from "fs";
import { getPool } from "./pool.js";
import { migrateFromFileStore, writeContentToDb } from "./cmsStore.js";
import { ensureSchema } from "./schema.js";
import {
  createEmptyCmsContent,
  DEFAULT_FD_RATES,
  DEFAULT_SECTION_ORDER,
  DEFAULT_SECTION_VISIBILITY,
  mergeFdRates
} from "../content/cmsDefaults.js";
import { contentFile } from "../paths.js";
const CONTENT_FILE = contentFile;
let initialized = false;
async function migrateExistingFileStoreIfPresent() {
  if (!fs.existsSync(CONTENT_FILE)) {
    return;
  }
  const { readContentFromFile } = await import("../fileStore.js");
  await migrateFromFileStore(readContentFromFile());
  console.log("[CMS DB] Migrated existing encrypted file store into SQL Server.");
}
async function seedDefaults() {
  await writeContentToDb({
    content: createEmptyCmsContent(),
    fdRates: mergeFdRates(DEFAULT_FD_RATES),
    sections: { ...DEFAULT_SECTION_VISIBILITY },
    sectionOrder: [...DEFAULT_SECTION_ORDER],
    updatedAt: (/* @__PURE__ */ new Date()).toISOString()
  });
}
async function initDatabase() {
  if (initialized) {
    return;
  }
  await ensureSchema();
  const pool = await getPool();
  const result = await pool.request().query(
    "SELECT COUNT(1) AS count FROM dbo.cms_content_fields"
  );
  const isEmpty = (result.recordset[0]?.count ?? 0) === 0;
  if (isEmpty) {
    if (fs.existsSync(CONTENT_FILE)) {
      await migrateExistingFileStoreIfPresent();
    } else {
      await seedDefaults();
      console.log("[CMS DB] Seeded default CMS content into SQL Server.");
    }
  }
  initialized = true;
  console.log("[CMS DB] Connected to SQL Server and schema is ready.");
}
import { readContentFromDb } from "./cmsStore.js";
import { writeContentToDb as writeContentToDb2 } from "./cmsStore.js";
export {
  initDatabase,
  readContentFromDb as readContentFromDatabase,
  writeContentToDb2 as writeContentToDatabase
};
