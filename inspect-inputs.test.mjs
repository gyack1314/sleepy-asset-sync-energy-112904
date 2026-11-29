import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspectInputs } from './inspect-inputs.mjs';

const entry = fileURLToPath(new URL('./inspect-inputs.mjs', import.meta.url));
const expected = ["sleep.json"];

test('项目资料齐全，字节数与文件一致', async () => {
  const files = await inspectInputs();
  assert.deepEqual(files.map(file => file.name), expected);
  for (const { name, bytes } of files) {
    assert.equal(bytes, (await readFile(new URL('./inputs/' + name, import.meta.url))).length);
  }
});

test('从另一个工作目录启动仍可找到内置资料', async () => {
  const got = spawnSync(process.execPath, [entry], { cwd: tmpdir(), encoding: 'utf8' });
  assert.equal(got.status, 0, got.stderr);
  assert.deepEqual(JSON.parse(got.stdout).files, await inspectInputs());
});

test('损坏的资料导致检查失败，并指出具体文件', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'input-check-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = join(folder, 'sample.json');
  for (const bad of ['[', '[]', Buffer.from([0xff])]) {
    await writeFile(file, bad);
    await assert.rejects(inspectInputs(folder), /sample\.json/);
  }
  const got = spawnSync(process.execPath, [entry, folder], { encoding: 'utf8' });
  assert.equal(got.status, 1);
  assert.match(got.stderr, /sample\.json/);
});
