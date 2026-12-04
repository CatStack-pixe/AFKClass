# 模块结构

## 浏览器扩展

`extension/manifest.json` 是 Manifest V3 入口。内容脚本按清单顺序加载到匹配的课程页面及子框架，播放驱动由顶层页面统一调度。

| 文件 | 职责 |
| --- | --- |
| `background.js` | 服务工作线程、页面身份校验、本地桥接通信 |
| `course_navigation_background.js` | 后台课程与章节导航校验 |
| `content.js` | 页面面板、题目读取与页面交互 |
| `playback.js` | 播放状态机、媒体识别、章节任务扫描与状态栏 |
| `playback_control.js` | 停止、继续和会话内扫描记录 |
| `course_navigation.js` | 页面课程与章节导航 |
| `course_policy.js` | 课程排除与导航策略 |
| `course_preferences.js` | 课程偏好开关 |
| `question_policy.js` | 章节作业及视频随堂题开关 |
| `video_context.js` | 当前视频文字证据的提取请求与身份绑定 |
| `video_quiz.js` | 视频弹题解析与处理状态 |

`playback.js` 分为决策核心、站点 DOM 适配层和驱动循环。测试可分别验证纯决策和实际适配行为。

## 可选本地服务

`bridge/server.py` 仅监听 `127.0.0.1:8765`。首次启动会在 `bridge/` 生成机器独立的 `bridge.json`；`--prepare-extension` 将相同令牌写入根目录的 `extension/bridge-config.json`。

| 文件 | 职责 |
| --- | --- |
| `server.py` | 本地 HTTP 接口、任务队列、模型调用 |
| `confidence_gate.py` | 两次推导结果与选项的校验 |
| `script_answers.py` | 已复核答案的精确匹配缓存 |
| `lecture_context.py` | 视频副本、字幕、OCR 采样与证据持久化 |
| `solution.schema.json` | 模型输出结构 |
| `solver_instructions.md` | 现有求解与复核提示 |

运行文件写入 `bridge/state/`，包括日志、任务记录、答案缓存与视频文字证据。它们与两份桥接配置一起保持在本机。

## 测试与发布

JavaScript 测试使用 Node.js 自带的测试运行器和模拟 DOM；Python 测试使用隔离的临时目录与服务依赖替身。测试会写入被忽略的 `.tmp/`。

`scripts/package_extension.py` 只打包显式列出的扩展源码，验证 Manifest 中声明的脚本和后台导入脚本都在包内，然后生成 ZIP 和 SHA-256 校验清单。
