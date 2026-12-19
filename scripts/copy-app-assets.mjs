// The Android shell serves these exact same app/ + shared/ files from a localhost WebView server.
import { cp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const assets = path.join(root, 'android', 'app', 'src', 'main', 'assets');
await rm(assets, { recursive: true, force: true });
await mkdir(assets, { recursive: true });
await cp(path.join(root, 'app'), path.join(assets, 'app'), { recursive: true });
await cp(path.join(root, 'shared'), path.join(assets, 'shared'), { recursive: true });
console.log('Copied app/ + shared/ into Android assets.');
