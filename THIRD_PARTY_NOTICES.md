# 第三方来源说明

`extension/playback.js` 基于 `875778261/xuexitong-auto-play` 的 v1.8.0 播放脚本演进，原始作者与更新来源保留在文件头中。当前集成核心标识为 1.9.8，扩展包版本为 0.3.37。

上游项目地址：

```text
https://github.com/875778261/xuexitong-auto-play
```

现有本地项目未附上游许可证文本，本仓库未为该部分代码补写或重新指定许可证。原文件中的 `docs/adr/`、`.scratch/` 与 `CONTEXT.md` 引用来自上游设计注释，并非本仓库附带的文件；本仓库模块说明见 `docs/architecture.md`。

Python OCR 与解码依赖单独通过依赖文件安装，没有把第三方运行时、模型权重或安装程序复制进仓库。
