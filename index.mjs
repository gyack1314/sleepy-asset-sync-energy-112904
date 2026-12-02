// 同步工具的程序化入口（供测试 / 其他 Node 脚本 import）。
// CLI 入口见 ./sync-tool.mjs 与 ./src/cli.mjs。
export * from './src/sleep-sync.mjs';
export { main as runCli } from './src/cli.mjs';
