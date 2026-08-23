# Project AIRI 上游说明

- 上游项目：Project AIRI
- 上游版本：0.11.3
- 上游仓库：`https://github.com/moeru-ai/airi`
- 许可证：MIT
- 本地参考副本：`assets/moeru-ai`

本目录移植了 `packages/core-agent` 的 Context Registry、Port 边界和消息投影组织方式。TypeScript 类型和 AIRI 专属服务依赖被移除，运行接口适配为灵犀当前的 CommonJS 与 Reply Graph。

上游主体与灵犀适配代码分文件保存。后续升级时先对照本文件列出的上游版本，再运行 v0.4 及其后全部回归测试。
