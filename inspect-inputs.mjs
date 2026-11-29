import { readdir, readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const bundled = fileURLToPath(new URL('./inputs/', import.meta.url));
const decode = new TextDecoder('utf-8', { fatal: true });

export async function inspectInputs(directory = bundled) {
  const records = [];
  const entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  if (!entries.length) throw new Error('资料目录为空');
  for (const entry of entries) {
    try {
      if (!entry.isFile()) throw new Error('只接受普通资料文件');
      const bytes = await readFile(join(directory, entry.name));
      const text = decode.decode(bytes);
      if (!text.trim()) throw new Error('空资料');
      if (entry.name.endsWith('.json')) {
        const value = JSON.parse(text);
        if (value === null || Array.isArray(value) || typeof value !== 'object') {
          throw new Error('JSON 资料应为对象');
        }
      }
      records.push({ name: entry.name, bytes: bytes.length });
    } catch (error) {
      throw new Error(entry.name + '：' + error.message, { cause: error });
    }
  }
  return records;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    if (process.argv.length > 3) throw new Error('用法：node ' + basename(process.argv[1]) + ' [资料目录]');
    const files = await inspectInputs(process.argv[2]);
    console.log(JSON.stringify({ files }, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
