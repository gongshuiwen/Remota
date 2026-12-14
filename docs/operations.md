# Remota amd64 候选包运行说明

Linux amd64 和 Windows amd64 候选包均包含服务端、内嵌管理台和 Agent，运行时无需 Go、Node.js 或 Python。Agent 本机确认需要交互式终端，执行命令需要对应平台的 `sh` 或 Windows PowerShell。已验收环境与剩余边界见[下文](#验收范围与剩余缺口)。

## 核对和解压

将取自可信交付渠道的候选包与同次交付的 SHA256SUMS 放在同一目录。以下示例中的版本应替换为实际版本。

Linux：

```sh
sha256sum --check SHA256SUMS
tar -xzf remota-0.1.0-rc.1-linux-amd64.tar.gz
cd remota-0.1.0-rc.1-linux-amd64
cat release.json
```

Windows PowerShell：

```powershell
$programDir = 'remota-0.1.0-rc.1-windows-amd64'
$archive = "$programDir.zip"
$hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $archive -ErrorAction Stop).Hash.ToLowerInvariant()
if ((Get-Content -LiteralPath 'SHA256SUMS' -Raw).TrimEnd() -cne "$hash  $archive") {
    throw 'Candidate checksum mismatch'
}
if (Test-Path -LiteralPath $programDir) { throw 'Use a fresh extraction directory' }
Expand-Archive -LiteralPath $archive -DestinationPath . -ErrorAction Stop
Set-Location -LiteralPath $programDir
Get-Content -LiteralPath 'release.json'
```

Linux 包内目录与程序的权限为 0755，RUNNING.md 与 release.json 为 0644。Windows 包的两个程序带 .exe 后缀，状态目录应位于支持本机 SQLite 和文件锁的磁盘，本次验证使用 NTFS。

将 release.json 的 version、target、revision、dirty 与本次交付记录逐项核对。目标应为 linux-amd64 或 windows-amd64，CI 产物应为 dirty=false。PR 构建的 revision 记录 CI 实际检出的合并提交，可能不同于 PR 头提交。SHA-256 用于检测损坏，来源和包校验值分别以同次交付的 release.json 和 SHA256SUMS 为准。

## 验收范围与剩余缺口

Linux amd64 候选 0.1.0-rc.1 于 2026-11-17 通过[托管 CI](https://github.com/gongshuiwen/Remota/actions/runs/44094070269) 和 WSL 独立复验，覆盖内嵌管理台、Agent、MCP、命令执行及撤权回收。代码来源为 e93e132，CI 实际检出 0226e62。完整记录见源码仓库 docs/implementation.md 的“干净来源 CI 与启动稳定性复验”一节。其他版本须按各自的来源与验收记录核对。

- 真实设备休眠与恢复仍待验证，普通时钟推进和清醒状态下跨租约观察不能代替该项验收。
- 既往有一次启动确认超时尚未定位，本轮重复验收未复现，仍保留为稳定性观察项。
- Windows amd64 候选包已通过本机解压启动验收，完整 HTTPS 复验与托管 CI 进度见源码仓库 docs/implementation.md 的“Windows amd64 候选包与 CI”一节。其他架构与 macOS 的原生发布验收仍待完成。

需要复验时，在包的 revision 对应源码检出中，按 docs/implementation.md 对应平台的候选包章节使用 tools/verify-release.mjs。dirty=true 的本机候选还需保留构建时的改动。包内 RUNNING.md 是本说明的构建时副本，测试依赖仅用于验收。

## 初始化与启动

以专用的普通用户运行，状态目录与程序目录分离。初始化只接受新空目录；已有状态须直接启动，不能重新初始化。

Linux：

```sh
./remota-server init --state-dir "$HOME/.local/state/remota"
./remota-server serve --state-dir "$HOME/.local/state/remota" \
  --listen 127.0.0.1:8080 --public-url http://127.0.0.1:8080
```

Windows PowerShell：

```powershell
$state = Join-Path $env:LOCALAPPDATA 'Remota\state'
.\remota-server.exe init --state-dir $state
.\remota-server.exe serve --state-dir $state --listen 127.0.0.1:8080 --public-url http://127.0.0.1:8080
```

初始化在当前终端一次性交付管理员口令、access 和 MCP 秘密。妥善保存，避免终端录屏、日志收集或重定向到共享文件。状态只保存摘要，无法再次取回这些秘密。若交付失败，按下文离线恢复处理。

浏览器访问 http://127.0.0.1:8080，输入管理员口令。管理台可签发、轮换与撤销凭据；新秘密只在当前弹窗交付，关闭后无法重新显示。服务的健康检查地址是 /healthz。

## 对外 HTTPS 接入

服务只监听回环 HTTP，由同机反向代理终止 TLS。例如公开地址为 https://assist.example.com，则启动参数为：

```sh
./remota-server serve --state-dir "$HOME/.local/state/remota" \
  --listen 127.0.0.1:8080 --public-url https://assist.example.com
```

Windows 使用上节的 `.\remota-server.exe serve` 命令，将 `--public-url` 改为同一公开 HTTPS 地址。

代理将该根地址下的所有路径转发至 http://127.0.0.1:8080，保留公开地址的 Host、原始方法、路径、查询参数和 Origin，不缓冲 MCP 流式应答。代理的响应与空闲超时应留足长轮询时间，例如 60 秒。浏览器、Agent 与 MCP 使用同一个公开根地址，MCP 端点为 /mcp；不部署在 URL 子路径。服务以配置的 public_url 校验 Host 和 Origin，不从转发头推断公开地址。

使用与公开域名匹配、客户端信任的证书。自建 CA 时分别为浏览器、Agent 所在系统和 MCP 客户端配置信任；不要关闭证书、Host、Origin 或 CSRF 校验。正常对外部署使用 HTTPS；非回环 HTTP 需要服务端和 Agent 分别显式允许，不用于此部署方式。

## Agent 与 MCP

在需要协助的设备上，从交互式终端运行：

```sh
./remota-agent --server https://assist.example.com
```

Windows 使用 `.\remota-agent.exe --server https://assist.example.com`。

按提示输入 access 凭据，秘密不回显。核对服务地址、操作方、期限和权限后，回车同意只读，输入 n 拒绝；输入 f 后还须输入 full 才允许执行命令。运行中输入 r 收紧为只读，输入 q 结束。Agent 会话和任务不会在程序重启后自动续接。

MCP 客户端使用 Streamable HTTP 连接 https://assist.example.com/mcp，通过其受信任的凭据配置机制提供 `Authorization: Bearer <MCP_TOKEN>`。占位符须替换为 MCP 凭据；不要把真实秘密放入命令行或源码。先完成初始化再调用工具。命令执行同时要求 MCP 凭据允许执行及设备本机同意 full；管理台中的接入指引提供地址与配置示例。

## 停止与离线恢复

前台运行时按 Ctrl+C。Linux 后台运行时向服务端发送 SIGTERM。确认进程已退出再操作状态目录。停止会收紧会话并通知 Agent 回收；服务进程退出本身不证明失联设备上的命令已退出，必要时在设备本机确认。状态目录只能被一个服务或恢复进程独占。

服务停止后，先检查不含秘密的持久元数据与待恢复操作：

```sh
./remota-server recover --state-dir "$HOME/.local/state/remota" --inspect
```

Windows 使用 `.\remota-server.exe recover --state-dir $state --inspect`。以下恢复操作使用相同的 Windows 程序路径和状态目录。

需要重置管理员口令时运行：

```sh
./remota-server recover --state-dir "$HOME/.local/state/remota" --reset-admin
```

新口令仍只在当前终端交付。撤销指定凭据可运行以下命令，多个 ID 重复提供 --revoke：

```sh
./remota-server recover --state-dir "$HOME/.local/state/remota" --revoke cred_REPLACE_WITH_ID
```

恢复会核实事务结果，并保守撤销结果未确定的操作所涉及的凭据。若初始化已提交但秘密交付失败，重置口令后须检查并撤销不可得的初始凭据，再登录管理台新建凭据。若恢复标记写入本身失败，也须核对最后成功提交的状态并完成必要撤销。恢复标记损坏、状态缺失、损坏或版本未知时应停止操作，保留原目录排查；不要删除状态、手工修改数据库或把它当作新部署初始化。

## 更换版本与状态保留

1. 核对新包校验值和 release.json，解压到新的程序目录。
2. 正常停止旧服务，确认退出后备份完整状态目录，保留访问权限；备份包含认证摘要，应按敏感数据管理。
3. 从新目录启动，继续使用原来的 --state-dir、监听地址和公开地址，核对健康状态、管理台登录与凭据元数据。设备与 MCP 客户端重新接入并完成授权。
4. 保留旧程序与升级前的离线备份，直到核对完成。当前没有自动升级或数据库迁移承诺；遇到未知状态版本须停止，不直接让旧程序读取新版本状态。

程序目录中的 release.json 和运行说明可以随包替换；状态目录不能被压缩包覆盖，也不应放进候选包。其他架构及 macOS 的交叉编译结果不构成本说明中的原生运行保证。
