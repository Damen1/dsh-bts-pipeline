import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { StateBus } from '../lib/state-bus.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const configPath = path.join(projectRoot, 'config/pipeline.config.json');
const indexHtmlPath = path.join(__dirname, 'index.html');

function readJson(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function getConfig() {
  return readJson(configPath, {});
}

function getPaths() {
  const cfg = getConfig();
  return {
    cfg,
    defFile: path.resolve(projectRoot, cfg.paths.definitionFile || 'config/pipeline.definition.json'),
    casesFile: path.resolve(projectRoot, cfg.paths.casesFile),
    whitelistFile: path.resolve(projectRoot, cfg.paths.apiWhitelistFile),
    kbFile: path.resolve(projectRoot, cfg.paths.knowledgeBaseFile),
    goldenDir: path.resolve(projectRoot, cfg.paths.goldenExamplesDir),
    stateFile: path.resolve(projectRoot, cfg.paths.stateFile),
    skillsDir: path.resolve(projectRoot, '.dsh/skills')
  };
}

const sseClients = new Set();
let runnerProc = null;
let runnerMode = null;
let runnerStartedAt = null;
let runnerLogs = [];

function getRunnerStatus() {
  return {
    active: Boolean(runnerProc && runnerProc.exitCode === null && !runnerProc.killed),
    pid: runnerProc ? runnerProc.pid : null,
    mode: runnerMode,
    startedAt: runnerStartedAt,
    recentLogs: runnerLogs.slice(-30)
  };
}

function readCurrentState() {
  const { stateFile } = getPaths();
  return readJson(stateFile, null);
}

function broadcastState() {
  const payload = readCurrentState();
  const packet = {
    state: payload,
    runner: getRunnerStatus()
  };
  const msg = `data: ${JSON.stringify(packet)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(msg);
    } catch {
      sseClients.delete(res);
    }
  }
}

let lastMtimeMs = 0;
setInterval(() => {
  try {
    const { stateFile } = getPaths();
    if (!fs.existsSync(stateFile)) return;
    const stat = fs.statSync(stateFile);
    if (stat.mtimeMs !== lastMtimeMs) {
      lastMtimeMs = stat.mtimeMs;
      broadcastState();
    }
  } catch {}
}, 400);

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk.toString();
      if (body.length > 5 * 1024 * 1024) reject(new Error('Payload too large'));
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

/**
 * 解析从 Excel / CSV 直接复制粘贴的表格文本
 * 支持列顺序：ID | 模块 | 名称 | 用例描述 | 预期日志关键字(逗号分隔) | 依赖知识键(逗号分隔)
 */
function parsePastedCases(rawText, existingCases = []) {
  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return [];

  const delimiter = lines[0].includes('\t') ? '\t' : ',';
  const imported = [];
  let seq = existingCases.length + 1;

  for (let i = 0; i < lines.length; i++) {
    const cols = lines[i].split(delimiter).map(c => c.trim().replace(/^"|"$/g, ''));
    // 自动跳过表头行
    if (i === 0 && /^(id|用例|tc|编号)/i.test(cols[0]) && cols.length >= 2 && /(名称|模块|name|module)/i.test(cols.join(' '))) {
      continue;
    }
    if (cols.length === 1) {
      imported.push({
        id: `TC-${String(seq++).padStart(3, '0')}`,
        module: 'general',
        name: cols[0].slice(0, 40),
        description: cols[0],
        expected_logs: [],
        requires_knowledge: []
      });
    } else {
      const id = cols[0] || `TC-${String(seq++).padStart(3, '0')}`;
      const mod = cols[1] || 'general';
      const name = cols[2] || cols[0];
      const desc = cols[3] || name;
      const expected = cols[4] ? cols[4].split(/[;|，,]/).map(s => s.trim()).filter(Boolean) : [];
      const reqKb = cols[5] ? cols[5].split(/[;|，,]/).map(s => s.trim()).filter(Boolean) : [];
      imported.push({ id, module: mod, name, description: desc, expected_logs: expected, requires_knowledge: reqKb });
    }
  }
  return imported;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  const p = getPaths();

  // 1. 页面首页
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(indexHtmlPath, 'utf8'));
    return;
  }

  // 2. 实时监控状态与 SSE
  if (req.method === 'GET' && url.pathname === '/api/state') {
    const state = readCurrentState();
    return sendJson(res, 200, state ? { ...state, _runner: getRunnerStatus() } : { empty: true, _runner: getRunnerStatus() });
  }

  if (req.method === 'GET' && url.pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive'
    });
    res.write(': connected\n\n');
    sseClients.add(res);
    res.write(`data: ${JSON.stringify({ state: readCurrentState(), runner: getRunnerStatus() })}\n\n`);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  // 3. 启动 / 停止流水线（页面一键启停，不用切终端）
  if (req.method === 'GET' && url.pathname === '/api/run/status') {
    return sendJson(res, 200, getRunnerStatus());
  }

  if (req.method === 'POST' && url.pathname === '/api/run/start') {
    try {
      const { mode = 'mock' } = await readJsonBody(req);
      if (runnerProc && runnerProc.exitCode === null && !runnerProc.killed) {
        return sendJson(res, 409, { ok: false, error: '已有流水线进程正在运行，请先停止后再启动' });
      }
      const runnerScript = path.join(projectRoot, 'workflows/local-runner.mjs');
      const flag = mode === 'real' ? '--real' : '--mock';
      runnerLogs = [];
      runnerMode = mode;
      runnerStartedAt = new Date().toISOString();

      runnerProc = spawn(process.execPath, [runnerScript, flag], {
        cwd: projectRoot,
        env: { ...process.env, DSH_REAL_RUN: mode === 'real' ? '1' : '' }
      });

      const pushLog = (prefix, chunk) => {
        const lines = chunk.toString().split(/\r?\n/).filter(Boolean);
        for (const l of lines) runnerLogs.push(`[${new Date().toISOString().slice(11, 19)}] ${prefix}${l}`);
        if (runnerLogs.length > 200) runnerLogs = runnerLogs.slice(-200);
      };
      runnerProc.stdout.on('data', d => pushLog('', d));
      runnerProc.stderr.on('data', d => pushLog('[ERR] ', d));
      runnerProc.on('close', (code) => {
        pushLog('', `流水线进程已退出 (code=${code})`);
        broadcastState();
      });

      broadcastState();
      return sendJson(res, 200, { ok: true, runner: getRunnerStatus() });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/run/stop') {
    if (runnerProc && runnerProc.exitCode === null && !runnerProc.killed) {
      runnerProc.kill('SIGTERM');
    }
    runnerProc = null;
    broadcastState();
    return sendJson(res, 200, { ok: true, runner: getRunnerStatus() });
  }

  // 4. 提问箱回填 & 单用例重跑
  if (req.method === 'POST' && url.pathname === '/api/answer') {
    try {
      const { questionId, answer } = await readJsonBody(req);
      const bus = new StateBus(projectRoot, p.cfg);
      const result = bus.resolveQuestion(questionId, answer);
      broadcastState();
      return sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/rerun') {
    try {
      const { caseId } = await readJsonBody(req);
      const bus = new StateBus(projectRoot, p.cfg);
      const updated = bus.rerunCase(caseId);
      broadcastState();
      return sendJson(res, 200, { ok: true, case: updated });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // 5. 可视化流水线定义 & 运行策略（免写代码配置）
  if (req.method === 'GET' && url.pathname === '/api/pipeline') {
    const definition = readJson(p.defFile, { name: '默认流水线', adapter: {}, stages: [] });
    return sendJson(res, 200, { config: p.cfg, definition });
  }

  if (req.method === 'PUT' && url.pathname === '/api/pipeline') {
    try {
      const { config: nextCfg, definition: nextDef } = await readJsonBody(req);
      if (nextCfg) {
        const mergedCfg = {
          ...p.cfg,
          model: nextCfg.model || p.cfg.model,
          concurrency: nextCfg.concurrency || p.cfg.concurrency,
          limits: nextCfg.limits || p.cfg.limits
        };
        writeJson(configPath, mergedCfg);
      }
      if (nextDef) {
        if (!Array.isArray(nextDef.stages) || nextDef.stages.length === 0) {
          return sendJson(res, 400, { ok: false, error: '流水线至少需要保留 1 个阶段' });
        }
        writeJson(p.defFile, nextDef);
      }
      return sendJson(res, 200, { ok: true });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // 6. 测试用例资源池 CRUD & Excel 粘贴批量导入
  if (req.method === 'GET' && url.pathname === '/api/cases') {
    return sendJson(res, 200, { cases: readJson(p.casesFile, []) });
  }

  if (req.method === 'PUT' && url.pathname === '/api/cases') {
    try {
      const { cases } = await readJsonBody(req);
      if (!Array.isArray(cases)) return sendJson(res, 400, { ok: false, error: 'cases 必须是数组' });
      writeJson(p.casesFile, cases);
      return sendJson(res, 200, { ok: true, count: cases.length });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/cases/import') {
    try {
      const { text, replace = false } = await readJsonBody(req);
      const current = readJson(p.casesFile, []);
      const parsed = parsePastedCases(text, replace ? [] : current);
      if (parsed.length === 0) return sendJson(res, 400, { ok: false, error: '未解析到有效用例行' });
      const next = replace ? parsed : [...current, ...parsed];
      writeJson(p.casesFile, next);
      return sendJson(res, 200, { ok: true, added: parsed.length, total: next.length, cases: next });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // 7. API 白名单 CRUD
  if (req.method === 'GET' && url.pathname === '/api/whitelist') {
    return sendJson(res, 200, readJson(p.whitelistFile, { sdk_prefix: 'bts_sdk', allowed_imports: [], allowed_apis: [], forbidden_patterns: [] }));
  }

  if (req.method === 'PUT' && url.pathname === '/api/whitelist') {
    try {
      const body = await readJsonBody(req);
      writeJson(p.whitelistFile, body);
      return sendJson(res, 200, { ok: true });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // 8. 黄金样例库 CRUD
  if (req.method === 'GET' && url.pathname === '/api/golden') {
    fs.mkdirSync(p.goldenDir, { recursive: true });
    const files = fs.readdirSync(p.goldenDir).filter(f => !f.startsWith('.')).map(name => ({
      name,
      content: fs.readFileSync(path.join(p.goldenDir, name), 'utf8')
    }));
    return sendJson(res, 200, { files });
  }

  if (req.method === 'PUT' && url.pathname === '/api/golden') {
    try {
      const { name, content } = await readJsonBody(req);
      const safeName = path.basename(String(name || '')).replace(/[^a-zA-Z0-9._-]/g, '_');
      if (!safeName) return sendJson(res, 400, { ok: false, error: '文件名不合法' });
      fs.mkdirSync(p.goldenDir, { recursive: true });
      fs.writeFileSync(path.join(p.goldenDir, safeName), String(content || ''), 'utf8');
      return sendJson(res, 200, { ok: true, name: safeName });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // 9. 知识库 CRUD
  if (req.method === 'GET' && url.pathname === '/api/kb') {
    return sendJson(res, 200, readJson(p.kbFile, { entries: {} }));
  }

  if (req.method === 'PUT' && url.pathname === '/api/kb') {
    try {
      const { entries } = await readJsonBody(req);
      writeJson(p.kbFile, { entries: entries || {} });
      return sendJson(res, 200, { ok: true });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // 10. 角色 Skill 提示词在线查看与编辑
  if (req.method === 'GET' && url.pathname === '/api/skills') {
    fs.mkdirSync(p.skillsDir, { recursive: true });
    const dirs = fs.readdirSync(p.skillsDir, { withFileTypes: true }).filter(d => d.isDirectory());
    const skills = dirs.map(d => {
      const mdPath = path.join(p.skillsDir, d.name, 'SKILL.md');
      return {
        name: d.name,
        content: fs.existsSync(mdPath) ? fs.readFileSync(mdPath, 'utf8') : ''
      };
    });
    return sendJson(res, 200, { skills });
  }

  if (req.method === 'PUT' && url.pathname === '/api/skills') {
    try {
      const { name, content } = await readJsonBody(req);
      const safeName = String(name || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
      if (!safeName) return sendJson(res, 400, { ok: false, error: 'Skill 名称只允许字母数字下划线横线' });
      const mdPath = path.join(p.skillsDir, safeName, 'SKILL.md');
      fs.mkdirSync(path.dirname(mdPath), { recursive: true });
      fs.writeFileSync(mdPath, String(content || ''), 'utf8');
      return sendJson(res, 200, { ok: true, name: safeName });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // 11. 报告查看
  if (req.method === 'GET' && url.pathname === '/api/report') {
    const state = readCurrentState();
    if (!state || !state.reportPath || !fs.existsSync(state.reportPath)) {
      return sendJson(res, 404, { ok: false, error: '报告尚未生成' });
    }
    return sendJson(res, 200, {
      ok: true,
      reportPath: state.reportPath,
      content: fs.readFileSync(state.reportPath, 'utf8')
    });
  }

  sendJson(res, 404, { error: 'Not Found' });
});

const cfg = getConfig();
const host = process.env.DASHBOARD_HOST || cfg.dashboard?.host || '127.0.0.1';
const port = Number(process.env.DASHBOARD_PORT || cfg.dashboard?.port || 8765);

server.listen(port, host, () => {
  console.log(`[Studio] DSH 基站测试可视化工作台已启动: http://${host}:${port}`);
});
