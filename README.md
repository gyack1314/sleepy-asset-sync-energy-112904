# 低功耗资产节点的休眠同步与能源保留

能量按样本给定单位核算，reserve 用于后续强制采样，窗口为左闭右开。prepare 只存片，active 是设备已整组组装并生效。 active 是设备反馈，不允许只凭晚到记录登记过期工作生效。sample 只引用当时已经生效的设置。

资料目录 inputs 包含 sleep.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
