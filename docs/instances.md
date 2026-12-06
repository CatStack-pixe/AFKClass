# 多实例隔离运行

根目录的 `instances.bat` 是 Windows 标准入口，用于启动、停止和查看多个相互隔离的 Edge 实例，每个实例可以登录不同账号、保持独立的扩展与浏览器状态。底层使用 Python 标准库，需要 Python 3.12+。

直接双击 `instances.bat` 会显示中文菜单，可输入实例名启动、停止或查看状态。关闭菜单不关闭已启动的浏览器。命令行方式支持传入完整参数，并保留原退出码。

## 用法

从仓库根目录执行：

```console
instances.bat start a b c --url "https://mooc1.xuexitong.com/"
instances.bat status
instances.bat stop a
instances.bat stop
```

| 命令 | 说明 |
| --- | --- |
| `start NAME [NAME ...]` | 创建（如不存在）并启动实例。已在运行的实例保持不动，不会重复启动或覆盖其扩展文件。 |
| `stop [NAME ...]` | 停止实例的 Edge 进程树。不带名称时停止全部已知实例。 |
| `status [NAME ...]` | 显示名称、运行状态、进程号、预留端口和配置目录。不带名称时列出全部。 |

实例名由 1 到 32 个字母、数字、`_` 或 `-` 组成，并以字母或数字开头。`start` 选项：

- `--url URL`：每个实例打开的页面，默认 `https://mooc1.xuexitong.com/`。
- `--no-window-fix`：跳过 Edge 最大化与置顶。

退出码：全部成功为 0；任一实例失败为 1；参数或名称无效为 2。

BAT 使用自身所在目录定位脚本，因此可以从其他工作目录调用，也支持带空格或中文的仓库路径。解释器依次选择：`AFK_PYTHON` 指定的 `python.exe`、仓库 `.venv\Scripts\python.exe`、Windows Python Launcher 的 `py -3`、PATH 中的 `python`。均需 Python 3.12+；没有合适解释器时返回 `9009`。

自动发现的 `.venv` 无效或版本过低时，会继续寻找其他解释器。显式设置的 `AFK_PYTHON` 无效时会直接报错，便于发现配置问题。

Python 管理脚本仍可直接调用；批处理入口不额外安装软件，也不写入账号或密码。

## 隔离内容

每个实例的全部可变状态都在 `.instances/<name>/` 下，该目录已被 Git 忽略：

| 路径 | 内容 |
| --- | --- |
| `profile/` | 该实例专用的 Edge `--user-data-dir`（登录态、Cookie、扩展存储） |
| `extension/` | 从 `extension/` 复制的扩展副本，每次启动时刷新 |
| `state/` | 预留的状态目录 |
| `logs/` | `instances.log`（编排日志）与 `edge.log`（浏览器输出） |
| `instance.json` | 进程号、进程创建标识、预留端口、启动时间和各目录路径 |

实例之间不共享任何路径。扩展副本不包含 `bridge-config.json`，因此共享检出目录里的令牌与端口不会进入任何实例。

## 进程识别与失败处理

启动、停止和状态查询会核对进程创建标识及完整的 `--user-data-dir` 参数。进程号被其他 Edge 进程复用时，不会结束那个进程。查询失败时保留记录并报告错误；启动后保存记录失败时，会清理本次启动的浏览器。

停止时先处理子进程，失败则保留主进程和记录以便重试。启动与停止操作互斥；另一个入口正在操作时会报错，稍后重试即可。

旧记录若缺少进程创建标识，且记录中的进程仍存在，会报告身份核验错误。先手动关闭对应实例，再从菜单启动，即可生成新记录。64 位 Edge 需要使用 64 位 Python 完成进程身份查询。

## 端口

每个实例在 `18765`–`18864` 范围内预留一个独立的本机端口，写入 `instance.json`。规则：

- 已有实例重启时沿用原端口；原端口被其他进程占用时重新分配。
- 不会与其他实例已预留的端口重复，也避开固定的 `8765`。
- 范围用尽时报错；确认不再使用后，停止实例并移除其目录，才能释放端口预留。

编排脚本**不会**启动桥接服务，端口仅作预留，使状态与配置保持隔离。各实例的扩展保留源码中的题目处理开关；不带桥接配置的副本仍可运行不依赖桥接的功能。

## Edge 最大化与置顶

启动后，脚本调用 `scripts/windows/edge-window.ps1`，按实例的 `--user-data-dir` 找到对应的 Edge 窗口，执行 `ShowWindow(SW_MAXIMIZE)` 和 `SetWindowPos(HWND_TOPMOST)`。窗口出现较慢时最多重试 30 秒。

这是尽力而为的步骤：找不到窗口、句柄失效或调用失败都只写入 `logs/instances.log` 并继续，不会中断启动或播放。助手脚本退出码：`0` 成功，`1` 未找到 Edge 进程或窗口，`2` 窗口句柄无效，`3` 调用失败。

也可单独运行（路径需与启动时的 `--user-data-dir` 一致，使用绝对路径）：

```console
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/windows/edge-window.ps1 -UserDataDir C:/path/to/AFKClass/.instances/a/profile
```

多个实例同时置顶并最大化时，窗口会互相覆盖；可从任务栏切换窗口，或使用 `--no-window-fix` 启动。

## 其他说明

- Edge 路径依次查找 `ProgramFiles(x86)`、`ProgramFiles`、`LOCALAPPDATA` 下的标准位置；可用环境变量 `AFK_EDGE_PATH` 指定完整路径。
- 扩展通过 `--load-extension` 加载。新版 Edge 若限制该开关，请在各实例的扩展管理页中手动加载其 `extension/` 副本。
- 浏览器配置、实例状态与日志属于本机数据；`.instances/` 已被 Git 忽略，也不会进入扩展发布包。
