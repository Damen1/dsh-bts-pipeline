import fs from 'node:fs';
import path from 'node:path';

export const STAGES = [
  { id: 0, key: 'AUDIT',  name: '1. 需求审查',   agent: 'Spec Auditor',       pool: 'SW', desc: '拆要素 · 查缺口' },
  { id: 1, key: 'CODE',   name: '2. 模板编码',   agent: 'Case Coder',         pool: 'SW', desc: '按黄金样例写代码' },
  { id: 2, key: 'GATE',   name: '3. 静态与质检', agent: 'AST门禁 + Reviewer', pool: 'SW', desc: 'API白名单 · 独立复核' },
  { id: 3, key: 'BTS',    name: '4. 基站联调',   agent: 'BTS Runner(工具)',   pool: 'HW', desc: '抢硬件锁 · 跑测取日志' },
  { id: 4, key: 'TRIAGE', name: '5. 失败归因',   agent: 'Failure Triage',     pool: 'SW', desc: '四选一诊断 · 限次自愈' },
  { id: 5, key: 'REPORT', name: '6. 汇总入报',   agent: 'Report Writer',      pool: 'SW', desc: '写入Fact JSON与报告' }
];

export const STAGE_INDEX = Object.fromEntries(STAGES.map(s => [s.key, s.id]));

function ensureDir(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function atomicWriteJson(filePath, data) {
  ensureDir(filePath);
  const content = JSON.stringify(data, null, 2);
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  for (let i = 0; i < 5; i++) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      if (i === 4) {
        fs.writeFileSync(filePath, content, 'utf8');
        try { fs.unlinkSync(tmpPath); } catch {}
        return;
      }
    }
  }
}

/**
 * StateBus：统一状态总线
 * - 负责维护 runtime/pipeline_state.json（供实时看板读取）
 * - 追加写 runtime/pipeline_events.jsonl（供全流程审计回放）
 * - 自动按 missing_key 去重合并 NEED_INFO 问题
 * - 人工提交答案后自动沉淀到 data/knowledge_base.json 并批量唤醒挂起用例
 */
export class StateBus {
  constructor(projectRoot, config) {
    this.root = projectRoot;
    this.config = config;
    this.stateFile = path.resolve(projectRoot, config.paths.stateFile);
    this.eventsFile = path.resolve(projectRoot, config.paths.eventsFile);
    this.kbFile = path.resolve(projectRoot, config.paths.knowledgeBaseFile);
    this.defFile = path.resolve(projectRoot, config.paths.definitionFile || 'config/pipeline.definition.json');
    this.state = null;
  }

  _loadConfiguredStages() {
    try {
      if (fs.existsSync(this.defFile)) {
        const def = JSON.parse(fs.readFileSync(this.defFile, 'utf8'));
        const enabled = (def.stages || []).filter(s => s.enabled !== false);
        if (enabled.length > 0) {
          return enabled.map((s, idx) => ({ ...s, id: idx }));
        }
      }
    } catch {}
    return STAGES;
  }

  initRun(cases, runMeta = {}) {
    const now = new Date().toISOString();
    const stages = this._loadConfiguredStages();
    this.state = {
      runId: runMeta.runId || `run-${Date.now()}`,
      model: this.config.model,
      startedAt: now,
      updatedAt: now,
      status: 'RUNNING',
      envCircuitTripped: false,
      consecutiveEnvFailures: 0,
      stages,
      concurrency: {
        maxSoftwareWorkers: this.config.concurrency.maxSoftwareWorkers,
        btsNodes: this.config.concurrency.btsNodes.filter(n => n.enabled !== false).map(n => ({
          id: n.id,
          label: n.label,
          host: n.host,
          lockedBy: null
        }))
      },
      summary: {
        total: cases.length,
        passed: 0,
        running: 0,
        readyBts: 0,
        needInfo: 0,
        failedBug: 0,
        blockedEnv: 0,
        blockedCode: 0,
        pending: cases.length
      },
      cases: cases.map(c => ({
        id: c.id,
        module: c.module || 'general',
        name: c.name,
        description: c.description || '',
        stage: 0,
        stageKey: 'AUDIT',
        status: 'PENDING',
        activeAgent: '队列等待',
        btsNode: null,
        codeRetries: 0,
        triageRetries: 0,
        startedAt: null,
        elapsedSec: 0,
        questionId: null,
        generatedCodePath: null,
        logSnippet: '',
        note: '等待上游并发槽位调度',
        trace: [`[${now.slice(11, 19)}] 入队等待调度`]
      })),
      questionsInbox: [],
      reportPath: null
    };

    ensureDir(this.eventsFile);
    fs.writeFileSync(this.eventsFile, '', 'utf8');
    this._emit('RUN_STARTED', { runId: this.state.runId, totalCases: cases.length });
    this._flush();
    return this.state;
  }

  loadState() {
    if (!fs.existsSync(this.stateFile)) return null;
    this.state = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
    return this.state;
  }

  getCase(caseId) {
    return this.state.cases.find(c => c.id === caseId);
  }

  updateCase(caseId, patch, traceLine = null) {
    const c = this.getCase(caseId);
    if (!c) throw new Error(`Unknown caseId: ${caseId}`);
    const now = new Date();
    if (!c.startedAt && patch.status === 'RUNNING') {
      c.startedAt = now.toISOString();
    }
    Object.assign(c, patch);
    const stageList = this.state.stages || STAGES;
    if (patch.stageKey) {
      const idx = stageList.findIndex(s => s.key === patch.stageKey);
      if (idx !== -1) c.stage = idx;
    } else if (typeof patch.stage === 'number' && stageList[patch.stage]) {
      c.stageKey = stageList[patch.stage].key;
    }
    if (c.startedAt) {
      c.elapsedSec = Math.max(1, Math.round((now.getTime() - new Date(c.startedAt).getTime()) / 1000));
    }
    if (traceLine) {
      c.trace.push(`[${now.toISOString().slice(11, 19)}] ${traceLine}`);
    }
    this._recomputeSummary();
    this._emit('CASE_UPDATED', { caseId, status: c.status, stageKey: c.stageKey, activeAgent: c.activeAgent, note: c.note });
    this._flush();
    return c;
  }

  lockBts(btsNodeId, caseId) {
    const node = this.state.concurrency.btsNodes.find(n => n.id === btsNodeId);
    if (!node) throw new Error(`Unknown BTS node: ${btsNodeId}`);
    if (node.lockedBy && node.lockedBy !== caseId) {
      throw new Error(`BTS node ${btsNodeId} already locked by ${node.lockedBy}`);
    }
    node.lockedBy = caseId;
    this._emit('BTS_LOCKED', { btsNodeId, caseId });
    this._flush();
  }

  unlockBts(btsNodeId, caseId) {
    const node = this.state.concurrency.btsNodes.find(n => n.id === btsNodeId);
    if (node && node.lockedBy === caseId) {
      node.lockedBy = null;
      this._emit('BTS_UNLOCKED', { btsNodeId, caseId });
      this._flush();
    }
  }

  /**
   * 登记 NEED_INFO 问题：自动按 missingKey 去重聚合，避免同一知识点反复问人
   */
  raiseQuestion({ caseId, missingKey, topic, detail, raisedBy, stageKey }) {
    const normalizedKey = String(missingKey || topic).trim().toUpperCase();
    let q = this.state.questionsInbox.find(item => item.missingKey === normalizedKey && !item.resolved);

    if (!q) {
      const nextNum = this.state.questionsInbox.length + 1;
      q = {
        id: `Q-${String(nextNum).padStart(2, '0')}`,
        missingKey: normalizedKey,
        topic: topic || missingKey,
        detail,
        raisedBy,
        blockedCases: [],
        resolved: false,
        answer: '',
        createdAt: new Date().toISOString(),
        resolvedAt: null
      };
      this.state.questionsInbox.push(q);
    }

    if (!q.blockedCases.includes(caseId)) {
      q.blockedCases.push(caseId);
    }

    this.updateCase(
      caseId,
      {
        stageKey: stageKey || this.getCase(caseId).stageKey,
        status: 'NEED_INFO',
        activeAgent: raisedBy,
        questionId: q.id,
        note: `缺知识挂起(${q.id}): ${q.topic}`
      },
      `${raisedBy} 触发 NEED_INFO -> 聚合至 ${q.id} (${q.topic})，自动跳过不阻塞主线`
    );

    this._emit('QUESTION_RAISED', { questionId: q.id, missingKey: normalizedKey, caseId });
    this._flush();
    return q;
  }

  /**
   * 人工提交答案：
   * 1. 标记问题已解决
   * 2. 自动沉淀进 data/knowledge_base.json（以后同类用例不再重复提问）
   * 3. 批量唤醒所有等待该问题的挂起用例
   */
  resolveQuestion(questionId, answerText) {
    this.loadState();
    const q = this.state.questionsInbox.find(item => item.id === questionId);
    if (!q) throw new Error(`Question not found: ${questionId}`);
    if (!answerText || !answerText.trim()) throw new Error('Answer cannot be empty');

    q.resolved = true;
    q.answer = answerText.trim();
    q.resolvedAt = new Date().toISOString();

    // 沉淀到知识库
    let kb = { entries: {} };
    if (fs.existsSync(this.kbFile)) {
      kb = JSON.parse(fs.readFileSync(this.kbFile, 'utf8'));
    }
    kb.entries = kb.entries || {};
    kb.entries[q.missingKey] = {
      topic: q.topic,
      answer: q.answer,
      source: `human_answer:${q.id}`,
      updatedAt: q.resolvedAt
    };
    atomicWriteJson(this.kbFile, kb);

    // 批量唤醒关联用例
    const wokenCases = [];
    for (const cid of q.blockedCases) {
      const c = this.getCase(cid);
      if (c && c.status === 'NEED_INFO' && c.questionId === q.id) {
        c.questionId = null;
        c.status = 'PENDING';
        c.stage = 0;
        c.stageKey = 'AUDIT';
        c.activeAgent = '待重调度';
        c.note = `已获取 ${q.id} 答案并写入知识库，等待自动续跑`;
        c.trace.push(`[${q.resolvedAt.slice(11, 19)}] 人工回答 ${q.id} 已沉淀至知识库 -> 自动唤醒重入队`);
        wokenCases.push(cid);
      }
    }

    if (this.state.status === 'WAITING_HUMAN' || this.state.status === 'COMPLETED') {
      this.state.status = 'RUNNING';
    }
    this._recomputeSummary();
    this._emit('QUESTION_RESOLVED', { questionId: q.id, missingKey: q.missingKey, wokenCases });
    this._flush();
    return { question: q, wokenCases };
  }

  /**
   * 单用例手动重跑（从看板点击触发）
   */
  rerunCase(caseId) {
    this.loadState();
    const c = this.getCase(caseId);
    if (!c) throw new Error(`Case not found: ${caseId}`);
    if (c.status === 'RUNNING') throw new Error(`Case ${caseId} is already running`);
    c.status = 'PENDING';
    c.stage = 0;
    c.stageKey = 'AUDIT';
    c.questionId = null;
    c.codeRetries = 0;
    c.triageRetries = 0;
    c.activeAgent = '待重调度';
    c.note = '已手动触发重跑，等待上游槽位调度';
    c.trace.push(`[${new Date().toISOString().slice(11, 19)}] 用户从看板触发手动重跑`);
    if (this.state.status !== 'RUNNING') {
      this.state.status = 'RUNNING';
    }
    this._recomputeSummary();
    this._emit('CASE_RERUN_REQUESTED', { caseId });
    this._flush();
    return c;
  }

  finishRun(status, reportPath = null) {
    this.state.status = status;
    if (reportPath) this.state.reportPath = reportPath;
    this._recomputeSummary();
    this._emit('RUN_FINISHED', { status, reportPath, summary: this.state.summary });
    this._flush();
  }

  _recomputeSummary() {
    const cases = this.state.cases;
    this.state.summary = {
      total: cases.length,
      passed: cases.filter(c => c.status === 'PASSED').length,
      running: cases.filter(c => c.status === 'RUNNING').length,
      readyBts: cases.filter(c => c.status === 'READY_BTS').length,
      needInfo: cases.filter(c => c.status === 'NEED_INFO').length,
      failedBug: cases.filter(c => c.status === 'FAILED_BUG').length,
      blockedEnv: cases.filter(c => c.status === 'BLOCKED_ENV').length,
      blockedCode: cases.filter(c => c.status === 'BLOCKED_CODE').length,
      pending: cases.filter(c => c.status === 'PENDING').length
    };
    this.state.updatedAt = new Date().toISOString();
  }

  _emit(type, payload) {
    const line = JSON.stringify({ ts: new Date().toISOString(), type, ...payload });
    ensureDir(this.eventsFile);
    fs.appendFileSync(this.eventsFile, `${line}\n`, 'utf8');
  }

  _flush() {
    atomicWriteJson(this.stateFile, this.state);
  }
}
