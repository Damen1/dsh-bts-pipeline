# DSH 基站测试多角色流水线工程骨架

面向 **DeepSeek Harness (DSH)** + 轻量模型（`deepseek4.1flash1017`）设计的基站自动化测试流水线工程：
- **确定性编排**：并发、基站硬件互斥锁、重试上限、阻塞跳过全由脚本控制，绝不让弱模型自由发挥。
- **5 个隔离 Subagent 角色**：需求审查 → 模板编码 → 静态白名单门禁/独立质检 → 日志四选一归因 → 事实报告撰稿。
- **零幻觉防线**：白名单强校验 + 断言防篡改 + `NEED_INFO` 去重聚合提问箱（回答一次自动沉淀知识库并唤醒挂起用例）。
- **离线可用实时看板**：纯 Node 原生 HTTP + SSE，零外部依赖，支持查看阶段拓扑、并行槽位、基站锁状态、轨迹与直接回答问题唤醒用例。

---

## 目录结构

```text
dsh-bts-pipeline/
├── config/pipeline.config.json        # 并发数、基站节点池、重试上限配置
├── data/
│   ├── cases.sample.json              # 示例测试用例列表（替换为你的真实用例）
│   ├── api_whitelist.json             # 合法 SDK API 白名单（静态门禁核心防线）
│   ├── knowledge_base.json            # 知识库（看板提交的答案会自动写入这里）
│   └── golden_examples/               # 黄金通过用例模板（供 Case Coder 照猫画虎）
├── .dsh/skills/                       # DSH 自动发现的 6 个 Skill（1 入口 + 5 角色）
├── plugins/bts-tools/                 # DSH Cordis Plugin 骨架与 cordis.patch.yml
├── workflows/
│   ├── bts-pipeline.dsh.js            # 固定给 DSH workflowEngine 运行的编排骨架
│   └── local-runner.mjs               # 本地演示/驱动器（可立刻验证看板与唤醒闭环）
├── lib/
│   ├── state-bus.mjs                  # 统一状态总线（pipeline_state.json + events.jsonl）
│   ├── static-gate.mjs                # 零模型静态门禁（语法 + API白名单 + 防删断言）
│   └── bts-adapter.mjs                # ★ 接入你现成登录基站/跑测/取日志代码的插槽
└── dashboard/
    ├── server.mjs                     # 本地 SSE 实时看板后端（默认 127.0.0.1:8765）
    └── index.html                     # 零 CDN 离线可用实时可视化前端
```

---

## 快速体验（全页面可视化操作，无需改代码）

无需安装任何第三方 npm 包（Node.js >= 18 即可直接跑）：

1. **只启动一个工作台服务即可**：
   ```powershell
   npm run dashboard
   ```
   浏览器打开 `http://127.0.0.1:8765`。

2. **在网页里完成全部操作**：
   - **Tab 1 实时监控看板**：右上角直接点 **「▶ 启动流水线(模拟演示)」** 或 **「▶ 启动真实联调」**，实时看整体进度、软件并发槽、基站互斥锁、6 阶段拓扑、并在提问箱填答唤醒挂起用例；
   - **Tab 2 可视化流水线构建器**：勾选启用/停用阶段、上移下移改顺序、新增阶段、配并发数与重试上限，点保存即时生效；
   - **Tab 3 用例池 / 基站池 / 系统对接**：表单维护或直接**从 Excel 复制粘贴批量导入用例**、增删基站 IP、填写你已有测试系统的执行命令模板与 API 白名单；
   - **Tab 4 知识库与角色 Prompt**：在线增删改知识库条目，以及直接编辑 `.dsh/skills/*/SKILL.md` 的角色提示词。

---

## 接入你的真实基站代码与 DSH（3 步）

1. **接入现成的登录基站与取日志代码**
   打开 `lib/bts-adapter.mjs`，修改 `runOnBaseStation()` 中的 `command` 与 `args`，指向你现有的执行脚本（或设置环境变量 `BTS_RUNNER_CMD`），并将你的真实基站列表写入 `config/pipeline.config.json` 的 `concurrency.btsNodes`。
2. **替换为你的真实用例、API 白名单与黄金样例**
   - 把合法 SDK 函数名填进 `data/api_whitelist.json`
   - 把 2~5 个已通过的真实好用例放进 `data/golden_examples/`
   - 把待测用例整理进 `data/cases.sample.json`
3. **在 DeepSeek Harness (DSH) 中挂载运行**
   - 将本项目作为工作目录打开 DSH（DSH 会自动发现 `.dsh/skills/` 下全部 6 个 Skill）；
   - 如需把确定性工具作为插件挂载，按需编辑 `plugins/bts-tools/cordis.patch.yml` 并核对 `plugins/bts-tools/src/index.ts` 与本机 DSH 的 `ctx.tools` / `docs/subsystems/workflow.md` 接口签名；
   - 启动 `npm run dashboard` 后，在 DSH 中调用 `bts-pipeline-entry` Skill 触发固定编排脚本 `workflows/bts-pipeline.dsh.js`。
