---
name: bts-pipeline-entry
description: 启动基站测试多角色流水线。严禁主模型临场编造或改写编排逻辑，只需读取固定脚本 workflows/bts-pipeline.dsh.js 并传入用例参数提交给 DSH workflow 工具运行。
invocation:
  modelInvocable: true
  userInvocable: true
---

# 基站测试流水线总入口规范

你正在一个使用轻量模型（`deepseek4.1flash1017`）的环境中运行。

## 绝对禁止事项
1. **禁止**由主会话直接逐条写几十个测试代码。
2. **禁止**临场重写或简化 `workflows/bts-pipeline.dsh.js` 中的并发、锁、重试与挂起逻辑。
3. **禁止**猜测文档中不存在的参数、API 或日志关键字。

## 标准执行步骤
1. 读取 `config/pipeline.config.json` 与 `workflows/bts-pipeline.dsh.js`。
2. 调用 DSH 的 `workflow` 工具，将 `workflows/bts-pipeline.dsh.js` 的内容原样作为 `script` 提交，并通过 `args` 传入：
   - `configPath`: `"config/pipeline.config.json"`
   - `casesPath`: 用户指定的用例文件路径（默认 `"data/cases.sample.json"`）
3. 流水线运行期间，告知用户可在本地看板查看实时进度与回答 `NEED_INFO` 问题。
4. 流水线返回最终汇总 JSON 后，向用户展示：通过率、疑似真 Bug 列表、待回答问题箱路径与报告文件路径。
