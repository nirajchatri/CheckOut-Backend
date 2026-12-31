import { mkdir, readFile, unlink, writeFile } from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function blobRoot(): string {
  const configured = String(process.env.BLOB_ROOT || '').trim();
  return configured || path.join(backendRoot, 'data', 'blobs');
}

export async function putBlob(relativePath: string, payload: Buffer): Promise<string> {
  const safe = relativePath.replace(/\\/g, '/').replace(/\.\./g, '');
  const full = path.join(blobRoot(), safe);
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, payload);
  return safe;
}

export async function getBlob(relativePath: string): Promise<Buffer | null> {
  const safe = relativePath.replace(/\\/g, '/').replace(/\.\./g, '');
  try {
    return await readFile(path.join(blobRoot(), safe));
  } catch {
    return null;
  }
}

export async function deleteBlob(relativePath: string): Promise<void> {
  const safe = relativePath.replace(/\\/g, '/').replace(/\.\./g, '');
  try {
    await unlink(path.join(blobRoot(), safe));
  } catch {
    /* already gone */
  }
}

export function backupBlobPath(userId: number, backupId: string): string {
  return `backups/${userId}/${backupId}.zip`;
}

export function chatBlobPath(userId: number): string {
  return `chat/${userId}.bin`;
}
