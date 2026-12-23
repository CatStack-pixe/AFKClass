# AFKClass

用于学习通课程页面的 Chrome / Edge 扩展，当前版本 **0.3.38**。

扩展负责视频与音频的播放接续、暂停恢复和章节导航。章节测验留给用户手动完成；可选的本地 Python 桥接服务提供视频文字提取及随堂题辅助。

## 安装

### 直接下载

发布的扩展包会列在 [GitHub Releases](https://github.com/CatStack-pixe/AFKClass/releases)。目前仓库尚无发布包，请按下方步骤从源码安装。

1. 下载仓库，或克隆到本地。
2. 在浏览器扩展管理页启用开发者模式，选择“加载已解压的扩展”。
3. 选择仓库里的 `extension/` 目录。
4. 打开课程学习页。页面左下角的“停止”“继续”控制播放接续。

更新源码后，在扩展管理页重新加载扩展，再刷新课程标签页。

扩展无需前端构建或 npm 依赖。基础播放功能可以独立运行；AI 与 OCR 功能需要额外启动 [本地桥接服务](docs/bridge.md)。

## 当前行为

- 按页面任务顺序处理已识别的视频和音频，并持续重试普通暂停、卡顿和慢加载。缺少任务编号的媒体会保留当前章节供检查，其余可识别的任务可以继续播放。
- 已接手的视频会播放到真实结束；进入页面前已完成的视频不会被自动重播。
- 视频真实结束后，最多等待平台完成回执 15 秒。回执迟到时，仅对具有明确任务编号的这条视频记录本轮继续状态，平台原始进度与完成标记保持原样。
- 章节测验与章节作业保留手动处理，播放导航继续寻找后续视频。
- 默认保留视频随堂题处理，关闭自动跨课程切换。具体开关见 [配置说明](docs/configuration.md)。

## Windows 实例管理

双击根目录的 `instances.bat` 打开交互菜单，可启动、停止或查看独立的 Edge 实例。选择操作后输入实例名称，例如 `a b c`；每次操作后返回菜单。退出菜单会保留已启动的浏览器。

每个实例使用独立的浏览器配置与扩展副本，登录状态保存在被忽略的 `.instances/` 中。入口会查找 Python 3.12+；[实例管理说明](docs/instances.md) 包含命令行参数及环境配置。

## 目录结构

```text
extension/                 浏览器直接加载的扩展源码
bridge/                    可选本地服务、答案校验和视频文字提取
instances.bat              Windows 实例管理交互入口
tests/
  javascript/              扩展与导航回归测试
  python/                  桥接、证据存储与答案校验测试
scripts/
  instances.py             实例管理后端
  windows/                 Windows 窗口管理
  test.py                  从仓库根目录运行测试
  package_extension.py     生成不含机器凭据的扩展压缩包
docs/                      架构、配置、桥接与版本说明
requirements-dev.txt       Python 测试依赖
requirements-ocr.txt        可选 OCR 依赖
pyproject.toml             Python 测试配置
```

`local/`、`.instances/`、`HANDOFF.md`、桥接令牌与 `state/` 运行数据均被 Git 忽略。

## 测试与打包

需要 Python 3.12+ 和支持 `node:test` 的 Node.js；本项目当前回归环境使用 Node.js 24。

```console
python -m pip install -r requirements-dev.txt
python scripts/test.py
python scripts/package_extension.py
```

单独运行扩展测试：

```console
python scripts/test.py --javascript
```

压缩包生成到 `dist/AFKClass-0.3.38.zip`，包含扩展和第三方来源说明。打包器核对扩展清单与文件哈希，并排除本机桥接配置。公开分发前需确认播放核心的上游授权。 [第三方来源说明](THIRD_PARTY_NOTICES.md)

## 文档与来源

- [模块结构](docs/architecture.md)
- [配置说明](docs/configuration.md)
- [本地桥接服务](docs/bridge.md)
- [实例管理](docs/instances.md)
- [答案缓存兼容策略](docs/cache_migration.md)
- [版本记录](docs/changelog.md)
- [第三方来源说明](THIRD_PARTY_NOTICES.md)
