# Remota

临时远程协助系统的重写设计，采用单实例服务端、主动出站的设备 Agent、内嵌管理台和远程 HTTP MCP。

当前已接入控制核心、服务端管理底座、Agent、MCP 通道和真实命令执行；服务端已内嵌管理台，支持登录、退出、快照、备注编辑、结束设备会话或 MCP 客户端，以及凭据管理、一次性秘密展示、中英文切换和接入指引。各平台的原生验证仍在进行，统一构建、运行入口与实际验证状态见[实施规划](docs/implementation.md)。

## 阅读路径

先了解整体架构，再阅读公共契约和所需领域；实现与验收分别使用对应入口。

| 阅读目标 | 入口 |
|---|---|
| 组件、状态归属与部署边界 | [整体架构](docs/architecture.md) |
| HTTP、身份、期限、错误与规则归属 | [契约总则](docs/contracts/README.md) |
| Agent、Admin 与健康检查的机器可读 HTTP 契约 | [OpenAPI YAML](api/openapi.yaml) |
| 设备接入、本机授权与租约 | [设备通道](docs/contracts/agent.md) |
| 命令、开始许可、证据与结算 | [任务语义](docs/contracts/tasks.md) |
| 管理登录、快照与凭据 | [管理员通道](docs/contracts/admin.md) |
| MCP 初始化、工具与错误分层 | [MCP 通道](docs/contracts/mcp.md) |
| 管理台刷新、身份隔离与交互 | [管理台交互](docs/product/console.md) |
| 阶段门槛、技术组合与项目结构 | [实施规划](docs/implementation.md#实现顺序与通过条件) |
| 验收覆盖与正常、异常场景 | [验收总清单](docs/contracts/acceptance/README.md#总体验收清单) |

## OpenAPI 文档预览

需要 Node.js 与 npm。首次使用先在仓库根目录执行 `npm install`，然后运行：

```sh
npm run docs:openapi
```

服务就绪后会自动在默认浏览器打开 [http://localhost:8080](http://localhost:8080)。启动脚本将文档打包为临时 JSON 并编码其中的链接，YAML 源文件保留中文锚点。修改 `api/` 中的 YAML 或共享消息 Schema 后预览会自动刷新，按 `Ctrl+C` 停止服务并清理临时文件。首次运行会通过 npm exec 下载 Scalar CLI。

预览中的本地 Markdown 链接会在同一地址显示为网页，支持中文标题定位和文档间的相对链接；页顶可返回 OpenAPI。

目录按标题层级生成，桌面端使用侧栏，窄屏可折叠，点击章节即可跳转。按 `/` 会展开目录、聚焦搜索框并选中已有关键词；正在输入文字、使用输入法或按住 Ctrl、Alt、Meta 时不会触发。目录搜索会实时过滤标题并高亮匹配文字，忽略英文大小写，保留匹配章节的父级。搜索后默认选中首个匹配项，↑/↓ 循环选择结果并保持选中项可见，Enter 跳转并聚焦目标标题，可继续用方向键或空格阅读正文。Esc 先清空搜索，搜索框为空时再按 Esc 会聚焦当前阅读章节；窄屏下跳转或返回正文时会收起目录。

正文滚动时会高亮当前章节，并在未搜索时保持对应目录项可见；折叠目录展开后也会定位当前项。键盘选中项使用边框提示，与当前阅读章节的高亮分别显示。

页面可见时每秒检查文档内容，保存修改后正文和目录会一起刷新，并保留搜索词、选中结果、搜索框焦点与光标或文字选区、目录展开状态、阅读位置和中文锚点。中文输入法组词期间会延后刷新，组词结束后由下一次检查继续；切回标签页时也会检查更新。预览不会改写文档源文件。

## 校验入口

- [构建与二进制启动验收](docs/implementation.md#27-集成与发布进展)：构建内嵌管理台的服务端及 Agent，验证产物独立运行。
- [静态契约校验](docs/contracts/acceptance/README.md#最小校验入口)：检查 OpenAPI、Schema、样例、生成内容、工具定义和文档链接，并提供 HTTP 契约测试入口。
- [技术验证复跑](docs/implementation.md#复跑入口与收口条件)：运行独立验证模块；平台结果以该文档记录为准。
- [控制核心验证](docs/implementation.md#21-控制核心结果)：从根模块运行状态机与竞态测试。
- [启动与管理底座](docs/implementation.md#22-启动与管理底座结果)：运行服务、检查恢复状态，并复跑服务端验证。
- [只读 Agent](docs/implementation.md#23-只读-agent-结果)：运行终端确认、设备通道和只读诊断，查看实际验证范围。
- [MCP 与任务闭环](docs/implementation.md#24-mcp-与任务闭环结果)：查看工具、设备端点和受控执行事实的验证范围。
- [真实平台执行](docs/implementation.md#25-真实平台执行进展)：查看 full 确认、进程回收和各平台验证范围。
- [管理台](docs/implementation.md#26-管理台进展)：运行登录、快照与备注和结束操作，复跑组件和真实浏览器测试。
- [消息 Schema](docs/contracts/schemas/messages.schema.json)与[共用样例](docs/contracts/acceptance/messages.json)：字段结构与校验数据的来源。

架构与契约保持编程语言无关；具体实现选型在实施规划维护。协议规则、消息结构和验收观察的权威来源见[规则归属](docs/contracts/README.md#阅读入口与规则归属)。
