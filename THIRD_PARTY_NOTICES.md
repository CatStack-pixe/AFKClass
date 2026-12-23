# 第三方来源说明

`extension/playback.js` 基于 `875778261/xuexitong-auto-play` 的 v1.8.0 播放脚本演进，原始作者与更新来源保留在文件头中。当前集成核心标识为 1.9.9，扩展包版本为 0.3.38。

上游项目地址：

```text
https://github.com/875778261/xuexitong-auto-play
```

上游 v1.8.0 标签和脚本头未提供许可证文本，公开分发前需取得并记录适用于该衍生脚本的授权。 [上游 v1.8.0 标签](https://github.com/875778261/xuexitong-auto-play/tree/5cc67ba61ccffbdca60503cd22b5278f6a71d3df)

脚本内对 `docs/adr/`、`.scratch/` 与 `CONTEXT.md` 的引用属于上游设计注释。本仓库的模块说明见 [架构说明](docs/architecture.md)。

Python OCR 与解码依赖单独通过依赖文件安装，没有把第三方运行时、模型权重或安装程序复制进仓库。
