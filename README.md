# AFKClass

适用于学习通课程页的 Chrome / Edge 扩展，用于接续视频与音频播放、章节导航和可选的随堂题辅助。当前版本 v0.3.38。

[下载最新版](https://github.com/CatStack-pixe/AFKClass/releases/latest) · [所有版本](https://github.com/CatStack-pixe/AFKClass/releases) · [配置说明](docs/configuration.md) · [版本记录](docs/changelog.md) · [本地桥接](docs/bridge.md) · [第三方来源](THIRD_PARTY_NOTICES.md)

## 功能

- 按页面任务顺序接续已识别的视频和音频，恢复意外暂停、卡顿和慢加载。
- 区分媒体真实结束与平台完成回执，避免重播已完成的视频，也不改写平台进度和完成标记。
- 随堂题辅助可以按配置暂停或关闭，章节测验和作业保留手动处理。
- 可选的本地 Python 桥接提供视频文字提取和答题辅助。
- Windows 实例使用独立 Edge 配置，可从交互菜单启动、停止和查看。

## 安装

1. 从 [最新版 Release](https://github.com/CatStack-pixe/AFKClass/releases/latest) 下载 `AFKClass-0.3.38.zip` 和 `AFKClass-0.3.38.sha256.json`。
2. 解压 ZIP。在 Chrome 或 Edge 扩展管理页启用开发者模式，选择“加载已解压的扩展”，再选择包含 `manifest.json` 的目录。
3. 从源码安装时，先克隆或下载本仓库，再选择其中的 `extension/` 目录。
4. 更新后重新加载扩展，并刷新课程标签页。

## 本地桥接

基础播放功能无需桥接服务。AI 与 OCR 功能需要额外启动本地 Python 服务，配置方法见[本地桥接说明](docs/bridge.md)。

## Windows 实例

双击根目录的 `instances.bat`，可管理独立的 Edge 实例和登录配置。命令行参数及环境要求见[实例管理说明](docs/instances.md)。

## 开发与打包

回归测试需要 Python 3.12+ 和 Node.js 24。

```console
python -m pip install -r requirements-dev.txt
python scripts/test.py
python scripts/package_extension.py
```

打包器生成扩展 ZIP 和配套 SHA-256 JSON，并验证公开文件清单与文件哈希。
