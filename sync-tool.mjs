#!/usr/bin/env node
// 仓库根目录的便捷入口：node sync-tool.mjs <command> ...
// 实现位于 src/cli.mjs，核心引擎位于 src/sleep-sync.mjs。
import { main } from './src/cli.mjs';

main().catch((error) => {
  console.error(`错误：${error.message}`);
  process.exitCode = 1;
});
