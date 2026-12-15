// Reconciled F03 regression: concurrent second writer is refused before state
// load, and sequential restart preserves owner A's saved exclusion.
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createApp } from '../../../server/app.mjs';

const root = process.argv[2];
if (!root || !path.basename(root).startsWith('reclaim-owner-lifetime-')) throw Error('Fixture root required');
const dataDir = path.join(root, 'data');
const update = async (app, body) => {
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const { token } = await (await fetch(base + '/api/state')).json();
  const response = await fetch(base + '/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Reclaim-Token': token },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw Error(await response.text());
};

let appA = null;
let appB = null;
try {
  appA = await createApp({ dataDir, routineProbe: async () => ({ scopes: [], notices: [] }) });
  await new Promise((resolve, reject) => {
    appA.server.once('error', reject);
    appA.server.listen(0, '127.0.0.1', resolve);
  });
  const portA = appA.server.address().port;
  await update(appA, { exclusions: ['owner-A-preserve-this'] });
  await fs.copyFile(path.join(root, 'data/state.json'), path.join(root, 'after-A.json'));

  let refusalCode = null;
  try {
    const concurrent = await createApp({ dataDir, routineProbe: async () => ({ scopes: [], notices: [] }) });
    await concurrent.close();
    throw new Error('Expected concurrent second createApp to refuse with DATA_DIRECTORY_IN_USE');
  } catch (err) {
    refusalCode = err?.code || null;
  }
  assert.equal(refusalCode, 'DATA_DIRECTORY_IN_USE');

  await appA.close();
  appA = null;

  appB = await createApp({ dataDir, routineProbe: async () => ({ scopes: [], notices: [] }) });
  await new Promise((resolve, reject) => {
    appB.server.once('error', reject);
    appB.server.listen(0, '127.0.0.1', resolve);
  });
  const portB = appB.server.address().port;
  await update(appB, { folderMinBytes: 123 });
  await fs.copyFile(path.join(root, 'data/state.json'), path.join(root, 'after-B.json'));
  await appB.close();
  appB = null;

  await fs.writeFile(
    path.join(root, 'sequential-result.json'),
    JSON.stringify({
      ports: [portA, portB],
      sameDataDirectory: true,
      concurrentRefused: true,
      refusalCode,
    }),
  );
} finally {
  if (appA) await appA.close().catch(() => {});
  if (appB) await appB.close().catch(() => {});
}
