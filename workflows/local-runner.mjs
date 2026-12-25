/**
 * 本地可独立运行的真实联调/演示驱动器：workflows/local-runner.mjs
 * =========================================================================
 * 用途：
 * 1. `node workflows/local-runner.mjs --mock`
 *    不需要配置 API Key 即可立刻跑通整条 6 阶段流水线，实时驱动本地可视化看板！
 * 2. 当有 NEED_INFO 挂起用例时，本脚本不会退出，而是持续监听看板里你提交的答案：
 *    你在网页提问箱点击“提交并唤醒”后，答案会自动写入 data/knowledge_base.json，
 *    本驱动器立刻自动唤醒关联用例续跑，直到全部用例完成并生成真实 Markdown 报告！
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StateBus } from '../lib/state-bus.mjs';
import { runStaticGate } from '../lib/static-gate.mjs';
import { runOnBaseStation } from '../lib/bts-adapter.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const config = JSON.parse(fs.readFileSync(path.join(projectRoot, 'config/pipeline.config.json'), 'utf8'));
const defFile = path.resolve(projectRoot, config.paths.definitionFile || 'config/pipeline.definition.json');
const pipelineDef = fs.existsSync(defFile) ? JSON.parse(fs.readFileSync(defFile, 'utf8')) : { adapter: null, stages: [] };
const casesData = JSON.parse(fs.readFileSync(path.resolve(projectRoot, config.paths.casesFile), 'utf8'));
const whitelistPath = path.resolve(projectRoot, config.paths.apiWhitelistFile);
const kbPath = path.resolve(projectRoot, config.paths.knowledgeBaseFile);

const mockMode = process.argv.includes('--mock') || (!process.argv.includes('--real') && !process.env.DSH_REAL_RUN);
const keepAliveForAnswers = !process.argv.includes('--once');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function loadKbEntries() {
  if (!fs.existsSync(kbPath)) return {};
  return JSON.parse(fs.readFileSync(kbPath, 'utf8')).entries || {};
}

function buildGeneratedPythonCode(tc, attempt, triageRetries) {
  const apiCall = tc.module === 'qos'
    ? (triageRetries === 0 ? `bts_sdk.ue.setup_pdu(conn, five_qi=1)` : `bts_sdk.ue.setup_pdu(conn, qi=1)`)
    : tc.module === 'cell'
      ? `bts_sdk.cell.deactivate(conn); bts_sdk.cell.activate(conn)`
      : tc.module === 'neighbor'
        ? `bts_sdk.cfg.set_neighbor(conn, pci=214)`
        : tc.module === 'phy'
          ? `bts_sdk.cfg.set_tdd_pattern(conn, pattern="4:1")`
          : `bts_sdk.ue.attach(conn, imsi="460000000000001")`;

  const assertions = (tc.expected_logs || ['OK'])
    .map(k => `        bts_sdk.log.assert_contains(logs, "${k}")`)
    .join('\n');

  const safeId = tc.id.toLowerCase().replace(/[^a-z0-9_]/g, '_');

  // 演示 TC-002 第 1 次漏写 finally 被静态门禁拦下并在第 2 次自动修复
  if (tc.id === 'TC-002' && attempt === 0) {
    return `import bts_sdk\ndef test_${safeId}(bts_node):\n    conn = bts_sdk.connect(bts_node["host"])\n    ${apiCall}\n    logs = bts_sdk.log.fetch_recent(conn, seconds=30)\n${assertions}\n`;
  }

  return `"""自动生成测试用例: ${tc.id} - ${tc.name}"""
import bts_sdk


def test_${safeId}(bts_node):
    conn = bts_sdk.connect(bts_node["host"])
    try:
        ${apiCall}
        logs = bts_sdk.log.fetch_recent(conn, seconds=30)
${assertions}
    finally:
        bts_sdk.cell.reset(conn)
        bts_sdk.disconnect(conn)
`;
}

function writeFinalReport(bus) {
  const s = bus.state.summary;
  const passRate = s.total > 0 ? ((s.passed / s.total) * 100).toFixed(1) : '0.0';
  const factSummary = {
    runId: bus.state.runId,
    generatedAt: new Date().toISOString(),
    summary: s,
    passRate: `${passRate}%`,
    failedBugs: bus.state.cases.filter(c => c.status === 'FAILED_BUG').map(c => ({ id: c.id, name: c.name, note: c.note, logSnippet: c.logSnippet })),
    openQuestions: bus.state.questionsInbox.filter(q => !q.resolved)
  };

  const reportsDir = path.resolve(projectRoot, config.paths.reportsDir);
  fs.mkdirSync(reportsDir, { recursive: true });
  const factPath = path.join(reportsDir, `fact_${bus.state.runId}.json`);
  const reportPath = path.join(reportsDir, `report_${bus.state.runId}.md`);
  fs.writeFileSync(factPath, JSON.stringify(factSummary, null, 2), 'utf8');

  const md = [
    `# 基站自动化测试流水线报告（${bus.state.runId}）`,
    ``,
    `- **生成时间**：${factSummary.generatedAt}`,
    `- **执行模型**：\`${config.model}\``,
    `- **通过率**：**${passRate}%**（通过 ${s.passed} / 总计 ${s.total}）`,
    ``,
    `## 1. 状态汇总（Fact JSON 确定性统计）`,
    `| 指标 | 数量 |`,
    `| :--- | ---: |`,
    `| 总用例数 | ${s.total} |`,
    `| 已通过 (PASSED) | ${s.passed} |`,
    `| 疑似基站 Bug (FAILED_BUG) | ${s.failedBug} |`,
    `| 缺知识挂起 (NEED_INFO) | ${s.needInfo} |`,
    `| 环境异常 (BLOCKED_ENV) | ${s.blockedEnv} |`,
    `| 编码阻断 (BLOCKED_CODE) | ${s.blockedCode} |`,
    ``,
    `## 2. 疑似基站产品 Bug 清单`,
    ...(factSummary.failedBugs.length
      ? factSummary.failedBugs.map(b => `- **${b.id} (${b.name})**：${b.note}\n\`\`\`text\n${b.logSnippet}\n\`\`\``)
      : ['- 无']),
    ``,
    `## 3. 待人工补充知识清单`,
    ...(factSummary.openQuestions.length
      ? factSummary.openQuestions.map(q => `- **${q.id} [${q.missingKey}]**：${q.topic}（阻塞用例：${q.blockedCases.join(', ')}）`)
      : ['- 所有知识缺口均已解决并沉淀至知识库'])
  ].join('\n');

  fs.writeFileSync(reportPath, md, 'utf8');
  return reportPath;
}

async function main() {
  const bus = new StateBus(projectRoot, config);
  bus.initRun(casesData);
  console.log(`[Runner] 流水线已启动 (${bus.state.runId})，模式: ${mockMode ? 'MOCK演示' : '真实联调'}`);
  console.log(`[Runner] 请在另一终端运行 "npm run dashboard" 后访问 http://${config.dashboard.host}:${config.dashboard.port}`);

  const activeSw = new Set();
  const busyBts = new Set();

  async function processUpstreamCase(caseId) {
    activeSw.add(caseId);
    try {
      bus.loadState();
      const tcMeta = casesData.find(x => x.id === caseId);
      const cState = bus.getCase(caseId);

      // Stage 1: Spec Auditor
      bus.updateCase(caseId, {
        stageKey: 'AUDIT',
        status: 'RUNNING',
        activeAgent: 'Spec Auditor',
        note: '正在核对模块文档与知识库，检查参数/接口完备性'
      }, 'Spec Auditor 启动审查');
      await sleep(1000 + Math.random() * 900);

      const kb = loadKbEntries();
      const missingKeys = (tcMeta.requires_knowledge || []).filter(k => !kb[k]);
      if (missingKeys.length > 0) {
        const key = missingKeys[0];
        bus.raiseQuestion({
          caseId,
          missingKey: key,
          topic: `缺少关键参数/规范定义：${key}`,
          detail: `用例 ${caseId} 涉及参数 ${key}，但当前资料文档与 knowledge_base.json 中均未定义其配置 API 与阈值，禁止模型猜测。`,
          raisedBy: 'Spec Auditor',
          stageKey: 'AUDIT'
        });
        return;
      }

      // Stage 2 & 3: Case Coder + 零模型静态门禁 + Reviewer
      let prevCode = null;
      for (let attempt = 0; attempt <= config.limits.maxCodeReviewRetries; attempt++) {
        bus.updateCase(caseId, {
          stageKey: 'CODE',
          status: 'RUNNING',
          activeAgent: 'Case Coder',
          codeRetries: attempt,
          note: attempt === 0 ? '正参照 golden_attach.py 模板生成代码' : `静态门禁打回，正在进行第 ${attempt} 次修复`
        }, attempt === 0 ? 'Case Coder 开始模板编码' : `Case Coder 第 ${attempt} 次修复`);
        await sleep(1100 + Math.random() * 800);

        const code = buildGeneratedPythonCode(tcMeta, attempt, cState.triageRetries || 0);
        const safeFileId = caseId.toLowerCase().replace(/[^a-z0-9_]/g, '_');
        const codePath = path.resolve(projectRoot, config.paths.generatedTestsDir, `test_${safeFileId}.py`);

        bus.updateCase(caseId, {
          stageKey: 'GATE',
          status: 'RUNNING',
          activeAgent: 'AST门禁 + Reviewer',
          generatedCodePath: codePath,
          note: '正在运行静态白名单门禁与独立质检'
        }, '运行零模型静态门禁 + 独立 Reviewer');
        await sleep(800 + Math.random() * 500);

        const gate = runStaticGate({ code, whitelistPath, previousCode: prevCode, tempFilePath: codePath });
        if (gate.passed) {
          bus.updateCase(caseId, {
            stageKey: 'GATE',
            status: 'READY_BTS',
            activeAgent: '排队等基站锁',
            note: `静态门禁(断言${gate.assertCount}条)与质检通过，排队等待空闲基站`
          }, 'Gate + Reviewer 全部通过 -> 进入基站联调队列');
          return;
        }

        prevCode = code;
        bus.updateCase(caseId, {
          note: `门禁打回: ${gate.errors.join('；')}`
        }, `静态门禁拦下缺陷: ${gate.errors.join('；')}`);
      }

      bus.updateCase(caseId, {
        stageKey: 'GATE',
        status: 'BLOCKED_CODE',
        activeAgent: 'Case Reviewer',
        note: '达到最大修复次数，自动挂起跳过'
      }, '编码质检超限 -> BLOCKED_CODE');
    } finally {
      activeSw.delete(caseId);
    }
  }

  async function processBtsCase(caseId, btsNode) {
    busyBts.add(btsNode.id);
    bus.lockBts(btsNode.id, caseId);
    try {
      bus.loadState();
      const tcMeta = casesData.find(x => x.id === caseId);
      const cState = bus.getCase(caseId);
      const kb = loadKbEntries();

      bus.updateCase(caseId, {
        stageKey: 'BTS',
        status: 'RUNNING',
        activeAgent: 'BTS Runner(工具)',
        btsNode: btsNode.id,
        note: `已锁定 ${btsNode.id}，正在执行联调与日志抓取`
      }, `锁定硬件槽位 ${btsNode.id} 开始执行`);

      const execRes = await runOnBaseStation({
        testCase: { ...tcMeta, triageRetries: cState.triageRetries, _resolvedSyncKnowledge: Boolean(kb['ERR_PHY_SYNC_0X4F']) },
        codePath: cState.generatedCodePath,
        btsNode,
        timeoutSec: config.limits.caseTimeoutSec,
        mockMode,
        adapterConfig: pipelineDef.adapter || null
      });

      if (execRes.ok) {
        bus.updateCase(caseId, {
          stageKey: 'REPORT',
          status: 'PASSED',
          activeAgent: 'Report Writer',
          btsNode: null,
          logSnippet: execRes.logSnippet,
          note: `在 ${btsNode.id} 联调通过，已写入报告事实表`
        }, `${btsNode.id} PASS -> 释放硬件锁并复位`);
        return;
      }

      // Stage 5: Failure Triage
      bus.updateCase(caseId, {
        stageKey: 'TRIAGE',
        status: 'RUNNING',
        activeAgent: 'Failure Triage',
        btsNode: null,
        logSnippet: execRes.logSnippet,
        note: '基站执行失败，正在基于裁剪日志做四选一归因'
      }, `${btsNode.id} FAIL -> 进入 Failure Triage 诊断`);
      await sleep(1200);

      if (execRes.mockHint === 'SCRIPT_BUG' && (cState.triageRetries || 0) < config.limits.maxTriageSelfHealRetries) {
        bus.updateCase(caseId, {
          stageKey: 'CODE',
          status: 'PENDING',
          triageRetries: (cState.triageRetries || 0) + 1,
          activeAgent: 'Failure Triage',
          note: '判定为 SCRIPT_BUG（参数名 five_qi 应为 qi），自动退回重编修复'
        }, 'Failure Triage 定性 SCRIPT_BUG -> 触发有界自愈重编');
      } else if (execRes.mockHint === 'UNKNOWN_CODE') {
        bus.raiseQuestion({
          caseId,
          missingKey: 'ERR_PHY_SYNC_0X4F',
          topic: '未知基站异常码 ERR_PHY_SYNC_0x4F 含义',
          detail: '联调日志出现 ERR_PHY_SYNC_0x4F，当前知识库无记录，请确认属于时钟环境问题还是基站产品 Bug。',
          raisedBy: 'Failure Triage',
          stageKey: 'TRIAGE'
        });
      } else {
        bus.updateCase(caseId, {
          stageKey: 'TRIAGE',
          status: 'FAILED_BUG',
          activeAgent: 'Failure Triage',
          note: '定性为疑似基站真 Bug（邻区热修改后 SIB4 版本未更新），已保留抓包证据'
        }, 'Failure Triage 定性 DUT_FAIL -> 标为 FAILED_BUG');
      }
    } finally {
      bus.unlockBts(btsNode.id, caseId);
      busyBts.delete(btsNode.id);
    }
  }

  // 主调度循环：支持双池并行 + 监听看板人工回答自动唤醒
  let lastReportedSignature = '';
  while (true) {
    bus.loadState();

    // 1. 填充下游基站硬件槽位（仅调度已启用节点）
    for (const node of config.concurrency.btsNodes.filter(n => n.enabled !== false)) {
      if (busyBts.has(node.id)) continue;
      const nextReady = bus.state.cases.find(c => c.status === 'READY_BTS');
      if (nextReady) {
        nextReady.status = 'RUNNING'; // 防止同轮重复调度
        processBtsCase(nextReady.id, node);
      }
    }

    // 2. 填充上游软件并发槽位
    while (activeSw.size < config.concurrency.maxSoftwareWorkers) {
      const nextPending = bus.state.cases.find(c => c.status === 'PENDING' && !activeSw.has(c.id));
      if (!nextPending) break;
      processUpstreamCase(nextPending.id);
    }

    // 3. 检查是否全部进入静默态（终态或挂起等待人工回答）
    const hasWork = activeSw.size > 0 || busyBts.size > 0 ||
      bus.state.cases.some(c => c.status === 'PENDING' || c.status === 'READY_BTS' || c.status === 'RUNNING');

    if (!hasWork) {
      const openQs = bus.state.questionsInbox.filter(q => !q.resolved);
      const sig = `${bus.state.summary.passed}-${bus.state.summary.failedBug}-${openQs.length}`;
      if (sig !== lastReportedSignature) {
        const reportPath = writeFinalReport(bus);
        const nextStatus = openQs.length > 0 ? 'WAITING_HUMAN' : 'COMPLETED';
        bus.finishRun(nextStatus, reportPath);
        lastReportedSignature = sig;
        console.log(`[Runner] 阶段结算完成 -> 状态: ${nextStatus}，报告已生成: ${reportPath}`);
        if (openQs.length > 0) {
          console.log(`[Runner] 当前有 ${openQs.length} 个聚合问题等待你在看板回复，回复后将自动唤醒挂起用例...`);
        }
      }

      if (!keepAliveForAnswers || openQs.length === 0) {
        if (!keepAliveForAnswers) break;
        // 全部完成后继续监听 1 秒间隔，支持用户在看板点击“手动重跑”
      }
    }

    await sleep(500);
  }
}

main().catch((err) => {
  console.error('[Runner Fatal]', err);
  process.exit(1);
});
