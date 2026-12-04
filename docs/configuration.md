# 配置说明

## 播放与课程

编辑 `extension/course_preferences.js`：

| 配置项 | 当前值 | 含义 |
| --- | --- | --- |
| `skipMentalHealth` | `false` | 心理健康课程按普通课程处理 |
| `autoSwitchCourses` | `false` | 关闭自动跨课程切换 |

学习页左下角可停止、继续播放。手动停止记录按当前标签页的课程保存；刷新后需显式继续。

## 随堂题与章节作业

编辑 `extension/question_policy.js`：

| 配置项 | 当前值 | 含义 |
| --- | --- | --- |
| `videoQuiz` | `true` | 启用视频随堂题处理 |
| `chapterHomework` | `false` | 章节作业保留手动完成 |
| `videoQuizRandomSingleChoice` | `true` | 视频单选与两选项判断使用现有随机选项流程 |

随机选项流程依赖当前页面身份和明确的批改反馈，不调用 AI 或 OCR。其他需要推导的路径使用可选本地桥接服务。修改开关后重新加载扩展并刷新学习页。

## 本机数据

以下文件由本机生成：

- `bridge/bridge.json`：桥接令牌和端口。
- `extension/bridge-config.json`：扩展连接本机服务的配置。
- `bridge/state/`：服务日志、缓存与证据文件。

这些路径已在 `.gitignore` 中排除。迁移到新设备时重新运行桥接初始化，勿把旧设备配置放入扩展发布包。
