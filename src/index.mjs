// src 目录的程序化入口：与仓库根 ./index.mjs 等价。
export * from './sleep-sync.mjs';
export { main as runCli } from './cli.mjs';
