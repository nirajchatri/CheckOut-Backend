import path from 'path';
import { fileURLToPath } from 'url';

const checkoutCmsDir = path.dirname(fileURLToPath(import.meta.url));
/** CheckOut-Backend package root (contains data/, sql/, package.json). */
export const backendRoot = path.resolve(checkoutCmsDir, '../..');
export const dataDir = path.join(backendRoot, 'data');
export const contentFile = path.join(dataDir, 'content.enc');
export const uploadsDir = path.join(dataDir, 'uploads');
