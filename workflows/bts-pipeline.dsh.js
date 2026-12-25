/**
 * DeepSeek Harness (DSH) 固定工作流编排脚本：workflows/bts-pipeline.dsh.js
 * =========================================================================
 * 设计目标（专为 deepseek4.1flash1017 弱模型定制）：
 * 1. 所有并发控制、基站互斥锁、重试上限、阻塞跳过逻辑均由此脚本确定性执行；
 * 2. 弱模型仅作为隔离短命 Subagent（agent()）参与 5 个极窄工位；
 * 3. 任何步骤返回 NEED_INFO 立即登记去重提问箱并跳过，绝不卡住后续用例；
 * 4. 每步流转实时写 StateBus，本地看板通过 SSE 实时可视化全部阶段与并发状态。
 *
 * 注：本脚本使用的 DSH 原语（agent / parallel / phase / log）签名请与你本机
 * DSH 安装目录中的 `docs/subsystems/workflow.md` 核对后直接使用。
 */

const fs = await import('node:fs');
const path = await import('node:path');
const { StateBus } = await import('../lib/state-bus.mjs');
const { runStaticGate } = await import('../lib/static-gate.mjs');
const { runOnBaseStation } = await import('../lib/bts-adapter.mjs');

const projectRoot = args.projectRoot || process.cwd();
const config = JSON.parse(fs.readFileSync(path.resolve(projectRoot, args.configPath || 'config/pipeline.config.json'), 'utf8'));
const defPath = path.resolve(projectRoot, config.paths.definitionFile || 'config/pipeline.definition.json');
const pipelineDef = fs.existsSync(defPath) ? JSON.parse(fs.readFileSync(defPath, 'utf8')) : { adapter: null };
const cases = JSON.parse(fs.readFileSync(path.resolve(projectRoot, args.casesPath || config.paths.casesFile), 'utf8'));
const whitelistPath = path.resolve(projectRoot, config.paths.apiWhitelistFile);
const goldenExample = fs.readFileSync(path.resolve(projectRoot, config.paths.goldenExamplesDir, 'golden_attach.py'), 'utf8');

function readKnowledgeBase() {
  return JSON.parse(fs.readFileSync(path.resolve(projectRoot, config.paths.knowledgeBaseFile), 'utf8'));
}

function readSkill(skillName) {
  return fs.readFileSync(path.resolve(projectRoot, '.dsh/skills', skillName, 'SKILL.md'), 'utf8');
}

function parseJsonStrict(raw) {
  if (typeof raw === 'object' && raw !== null) return raw;
  const text = String(raw || '').trim();
  const match = text.match(/```json\s*([\s\S]*?)```/) || [null, text];
  return JSON.parse(match[1].trim());
}

const bus = new StateBus(projectRoot, config);
bus.initRun(cases);

// ---------------------- 阶段 1~3：上游高并发备料流水线 ----------------------
async function prepareSingleCase(tc) {
  const kb = readKnowledgeBase();

  // Stage 1: 需求审查员（Spec Auditor）
  bus.updateCase(tc.id, {
    stageKey: 'AUDIT',
    status: 'RUNNING',
    activeAgent: 'Spec Auditor',
    note: '正在对照文档与知识库抽取测试要素与缺口'
  }, '启动隔离 Subagent: Spec Auditor');

  const auditRaw = await agent({
    name: `spec-auditor-${tc.id}`,
    prompt: `${readSkill('spec-auditor')}\n\n[用例]\n${JSON.stringify(tc)}\n\n[已有知识库]\n${JSON.stringify(kb.entries)}\n\n[API白名单]\n${fs.readFileSync(whitelistPath, 'utf8')}`
  });
  const audit = parseJsonStrict(auditRaw);

  if (audit.status === 'NEED_INFO' || (audit.missing_items && audit.missing_items.length > 0)) {
    const first = audit.missing_items[0] || { missing_key: `SPEC_${tc.id}`, topic: `${tc.id} 需求信息缺失`, detail: '审查员发现缺失信息' };
    bus.raiseQuestion({
      caseId: tc.id,
      missingKey: first.missing_key,
      topic: first.topic,
      detail: first.detail,
      raisedBy: 'Spec Auditor',
      stageKey: 'AUDIT'
    });
    return { id: tc.id, ready: false, status: 'NEED_INFO' };
  }

  // Stage 2 + Stage 3：模板编码 + 零模型静态门禁 + 独立质检（最多重试 maxCodeReviewRetries 次）
  let prevCode = null;
  let fixHint = '';
  let generatedCode = '';
  const maxRetries = config.limits.maxCodeReviewRetries;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    bus.updateCase(tc.id, {
      stageKey: 'CODE',
      status: 'RUNNING',
      activeAgent: 'Case Coder',
      codeRetries: attempt,
      note: attempt === 0 ? '正在参照黄金样例模板生成代码' : `正在根据质检反馈进行第 ${attempt} 次定向修复`
    }, attempt === 0 ? '启动隔离 Subagent: Case Coder' : `Case Coder 第 ${attempt} 次修复: ${fixHint}`);

    const coderRaw = await agent({
      name: `case-coder-${tc.id}-r${attempt}`,
      prompt: `${readSkill('case-coder')}\n\n[结构化要素]\n${JSON.stringify(audit.structured_spec)}\n\n[黄金样例]\n${goldenExample}\n\n[API白名单]\n${fs.readFileSync(whitelistPath, 'utf8')}\n\n[上轮问题反馈]\n${fixHint || '无'}`
    });
    const coder = parseJsonStrict(coderRaw);

    if (coder.status === 'NEED_INFO') {
      const first = (coder.missing_items && coder.missing_items[0]) || { missing_key: `API_${tc.id}`, topic: `${tc.id} 缺少接口定义`, detail: '编码员无法定位所需 API' };
      bus.raiseQuestion({ caseId: tc.id, missingKey: first.missing_key, topic: first.topic, detail: first.detail, raisedBy: 'Case Coder', stageKey: 'CODE' });
      return { id: tc.id, ready: false, status: 'NEED_INFO' };
    }

    generatedCode = coder.code;
    const safeFileId = tc.id.toLowerCase().replace(/[^a-z0-9_]/g, '_');
    const codePath = path.resolve(projectRoot, config.paths.generatedTestsDir, `test_${safeFileId}.py`);

    // Stage 3A: 纯脚本静态门禁（零模型防幻觉）
    bus.updateCase(tc.id, {
      stageKey: 'GATE',
      status: 'RUNNING',
      activeAgent: 'AST门禁 + Reviewer',
      generatedCodePath: codePath,
      note: '正在执行零模型静态语法与 API 白名单门禁校验'
    }, '执行零模型静态门禁检查');

    const gate = runStaticGate({ code: generatedCode, whitelistPath, previousCode: prevCode, tempFilePath: codePath });
    if (!gate.passed) {
      fixHint = `静态门禁未通过：${gate.errors.join('；')}`;
      prevCode = generatedCode;
      continue;
    }

    // Stage 3B: 独立上下文质检员（Case Reviewer）
    const reviewRaw = await agent({
      name: `case-reviewer-${tc.id}-r${attempt}`,
      prompt: `${readSkill('case-reviewer')}\n\n[原始用例]\n${JSON.stringify(tc)}\n\n[待检代码]\n${generatedCode}`
    });
    const review = parseJsonStrict(reviewRaw);

    if (review.status === 'APPROVE') {
      bus.updateCase(tc.id, {
        stageKey: 'GATE',
        status: 'READY_BTS',
        activeAgent: '排队等基站锁',
        note: '静态门禁与独立质检全部通过，进入 READY_TO_RUN 队列'
      }, 'Gate + Reviewer 全部通过 -> 进入基站联调队列');
      return { id: tc.id, ready: true, codePath, code: generatedCode };
    }

    fixHint = review.fix_instruction || (review.issues || []).join('；');
    prevCode = generatedCode;
  }

  bus.updateCase(tc.id, {
    stageKey: 'GATE',
    status: 'BLOCKED_CODE',
    activeAgent: 'Case Reviewer',
    note: `超过最大修复次数(${maxRetries})，自动挂起跳过: ${fixHint}`
  }, `编码质检超限(${maxRetries}次)，标为 BLOCKED_CODE 并跳过`);
  return { id: tc.id, ready: false, status: 'BLOCKED_CODE' };
}

// 受控并发扇出工具（保证不超过 maxSoftwareWorkers）
async function runWithConcurrency(items, limit, workerFn) {
  const results = [];
  let idx = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const current = items[idx++];
      results.push(await workerFn(current));
    }
  });
  await Promise.all(runners);
  return results;
}

log('Phase 1-3: 启动上游高并发备料流水线');
const preparedList = await phase('prepare', async () =>
  runWithConcurrency(cases, config.concurrency.maxSoftwareWorkers, prepareSingleCase)
);

// ---------------------- 阶段 4~5：下游基站互斥锁联调 + 限次自愈 ----------------------
const readyQueue = preparedList.filter(item => item.ready);
const btsNodes = config.concurrency.btsNodes;

async function runBtsWorkerLoop(btsNode) {
  while (readyQueue.length > 0 && !bus.state.envCircuitTripped) {
    const job = readyQueue.shift();
    if (!job) break;
    const tc = cases.find(c => c.id === job.id);

    bus.lockBts(btsNode.id, tc.id);
    try {
      bus.updateCase(tc.id, {
        stageKey: 'BTS',
        status: 'RUNNING',
        activeAgent: 'BTS Runner(工具)',
        btsNode: btsNode.id,
        note: `已锁定 ${btsNode.id}，正在执行联调并采集日志`
      }, `抢占硬件锁 ${btsNode.id} 开始联调`);

      const execRes = await runOnBaseStation({
        testCase: tc,
        codePath: job.codePath,
        btsNode,
        timeoutSec: config.limits.caseTimeoutSec,
        mockMode: Boolean(args.mockMode),
        adapterConfig: pipelineDef.adapter || null
      });

      if (execRes.ok) {
        bus.state.consecutiveEnvFailures = 0;
        bus.updateCase(tc.id, {
          stageKey: 'REPORT',
          status: 'PASSED',
          activeAgent: 'Report Writer',
          btsNode: null,
          logSnippet: execRes.logSnippet,
          note: `在 ${btsNode.id} 联调通过 (${execRes.durationSec}s)`
        }, `${btsNode.id} PASS -> 释放硬件锁并计入通过`);
      } else {
        // Stage 5: 失败归因（Failure Triage，仅喂裁剪后的关键日志窗口）
        bus.updateCase(tc.id, {
          stageKey: 'TRIAGE',
          status: 'RUNNING',
          activeAgent: 'Failure Triage',
          btsNode: null,
          logSnippet: execRes.logSnippet,
          note: '联调失败，已裁剪关键日志窗口，正在四选一归因'
        }, `${btsNode.id} FAIL -> 进入 Failure Triage 归因`);

        const triageRaw = await agent({
          name: `failure-triage-${tc.id}`,
          prompt: `${readSkill('failure-triage')}\n\n[用例]\n${JSON.stringify(tc)}\n\n[代码]\n${job.code}\n\n[裁剪后关键日志]\n${execRes.logSnippet}`
        });
        const triage = parseJsonStrict(triageRaw);

        if (triage.category === 'ENV_ISSUE') {
          bus.state.consecutiveEnvFailures += 1;
          bus.updateCase(tc.id, { stageKey: 'TRIAGE', status: 'BLOCKED_ENV', activeAgent: 'Failure Triage', note: `环境异常: ${triage.summary}` }, `定性 ENV_ISSUE: ${triage.summary}`);
          if (bus.state.consecutiveEnvFailures >= config.limits.consecutiveEnvFailureTrip) {
            bus.state.envCircuitTripped = true;
            log('触发基站环境熔断：连续环境异常超限，暂停联调队列');
          }
        } else if (triage.category === 'NEED_INFO') {
          const first = (triage.missing_items && triage.missing_items[0]) || { missing_key: `LOG_${tc.id}`, topic: `${tc.id} 未知日志错误`, detail: triage.summary };
          bus.raiseQuestion({ caseId: tc.id, missingKey: first.missing_key, topic: first.topic, detail: first.detail, raisedBy: 'Failure Triage', stageKey: 'TRIAGE' });
        } else {
          bus.updateCase(tc.id, { stageKey: 'TRIAGE', status: 'FAILED_BUG', activeAgent: 'Failure Triage', note: `疑似基站真Bug: ${triage.summary}` }, `定性 DUT_FAIL: ${triage.summary}`);
        }
      }
    } finally {
      bus.unlockBts(btsNode.id, tc.id);
    }
  }
}

log(`Phase 4-5: 启动 ${btsNodes.length} 路基站物理联调槽`);
await phase('bts_execute', async () => Promise.all(btsNodes.map(node => runBtsWorkerLoop(node))));

// ---------------------- 阶段 6：确定性 Fact JSON + 报告生成 ----------------------
const factSummary = {
  runId: bus.state.runId,
  generatedAt: new Date().toISOString(),
  summary: bus.state.summary,
  failedBugs: bus.state.cases.filter(c => c.status === 'FAILED_BUG').map(c => ({ id: c.id, name: c.name, note: c.note, logSnippet: c.logSnippet })),
  openQuestions: bus.state.questionsInbox.filter(q => !q.resolved)
};

const factPath = path.resolve(projectRoot, config.paths.reportsDir, `fact_${bus.state.runId}.json`);
fs.mkdirSync(path.dirname(factPath), { recursive: true });
fs.writeFileSync(factPath, JSON.stringify(factSummary, null, 2), 'utf8');

const reportMd = await agent({
  name: 'report-writer',
  prompt: `${readSkill('report-writer')}\n\n[确定性统计 Fact JSON]\n${JSON.stringify(factSummary, null, 2)}`
});
const reportPath = path.resolve(projectRoot, config.paths.reportsDir, `report_${bus.state.runId}.md`);
fs.writeFileSync(reportPath, typeof reportMd === 'string' ? reportMd : JSON.stringify(reportMd, null, 2), 'utf8');

const finalStatus = factSummary.openQuestions.length > 0 ? 'WAITING_HUMAN' : 'COMPLETED';
bus.finishRun(finalStatus, reportPath);

return { runId: bus.state.runId, status: finalStatus, summary: bus.state.summary, reportPath, factPath };
