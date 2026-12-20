import { isSqlConfigured } from "./db/config.js";
import { initDatabase, readContentFromDatabase, writeContentToDatabase } from "./db/init.js";
import { readContentFromFile, writeContentToFile } from "./fileStore.js";
async function initializeStore() {
  if (isSqlConfigured()) {
    await initDatabase();
  }
}
async function readContent() {
  if (isSqlConfigured()) {
    return readContentFromDatabase();
  }
  return readContentFromFile();
}
async function writeContent(data) {
  if (isSqlConfigured()) {
    await writeContentToDatabase(data);
    return;
  }
  writeContentToFile(data);
}
function getStorageMode() {
  return isSqlConfigured() ? "sql" : "file";
}
export {
  getStorageMode,
  initializeStore,
  readContent,
  writeContent
};
