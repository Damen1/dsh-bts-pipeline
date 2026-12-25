import { spawn } from 'node:child_process';

/**
 * 日志关键窗口裁剪器：
 * 绝不把几十 MB 的基站原始日志塞给 Flash 弱模型，只截取异常关键字前后窗口，压到 ~2KB 以内。
 */
export function extractKeyLogWindow(rawLog, maxChars = 2000) {
  if (!rawLog) return '';
  const lines = rawLog.split(/\r?\n/);
  const errorPatterns = /(ERROR|FAIL|EXCEPTION|TIMEOUT|ASSERT|ERR_|ALARM|ABORT)/i;
  const hitIndices = [];
  lines.forEach((line, idx) => {
    if (errorPatterns.test(line)) hitIndices.push(idx);
  });

  let snippet;
  if (hitIndices.length === 0) {
    snippet = lines.slice(-40).join('\n');
  } else {
    const picked = new Set();
    for (const idx of hitIndices.slice(0, 6)) {
      for (let k = Math.max(0, idx - 4); k <= Math.min(lines.length - 1, idx + 6); k++) {
        picked.add(k);
      }
    }
    snippet = Array.from(picked)
      .sort((a, b) => a - b)
      .map(i => `L${i + 1}: ${lines[i]}`)
      .join('\n');
  }

  return snippet.length > maxChars ? `${snippet.slice(0, maxChars)}\n...[truncated]` : snippet;
}

/**
 * 基站联调适配层（核心接入点）：
 * ------------------------------------------------------------
 * 你已经有现成的登录基站与取日志代码，只需修改下面 runOnBaseStation()
 * 中的命令调用即可把真实基站环境接入整个 DSH 流水线！
 * ------------------------------------------------------------
 */
export async function runOnBaseStation({ testCase, codePath, btsNode, timeoutSec = 180, mockMode = false, adapterConfig = null }) {
  if (mockMode) {
    return runMockBtsExecution({ testCase, btsNode });
  }

  // 从可视化页面配置的 commandTemplate 动态拼装命令（无需手改代码）
  const template = (adapterConfig && adapterConfig.commandTemplate)
    || process.env.BTS_RUNNER_CMD
    || 'pytest {{codePath}} --bts-host={{btsHost}} -q --tb=short';

  const renderedCmd = template
    .replaceAll('{{codePath}}', codePath)
    .replaceAll('{{btsHost}}', btsNode.host || '')
    .replaceAll('{{btsId}}', btsNode.id || '')
    .replaceAll('{{caseId}}', testCase.id || '');

  const cwd = (adapterConfig && adapterConfig.workingDir) ? adapterConfig.workingDir : undefined;
  const successCode = (adapterConfig && typeof adapterConfig.successExitCode === 'number') ? adapterConfig.successExitCode : 0;

  return new Promise((resolve) => {
    const started = Date.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const child = spawn(renderedCmd, { shell: true, cwd });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutSec * 1000);

    child.stdout.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });

    child.on('close', (exitCode) => {
      clearTimeout(timer);
      const rawLog = `${stdout}\n${stderr}`.trim();
      resolve({
        ok: !timedOut && exitCode === successCode,
        timedOut,
        exitCode,
        durationSec: Math.round((Date.now() - started) / 1000),
        rawLog,
        logSnippet: extractKeyLogWindow(rawLog)
      });
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        ok: false,
        timedOut: false,
        exitCode: -1,
        durationSec: Math.round((Date.now() - started) / 1000),
        rawLog: err.message,
        logSnippet: `ENV_SPAWN_ERROR: ${err.message}`
      });
    });
  });
}

async function runMockBtsExecution({ testCase, btsNode }) {
  await new Promise(r => setTimeout(r, 2200 + Math.floor(Math.random() * 1400)));

  if (testCase.id === 'TC-006') {
    const rawLog = [
      `[INFO] Connected to ${btsNode.host}`,
      `[INFO] Applied neighbor PCI=214 via bts_sdk.cfg.set_neighbor`,
      `[ERROR] AssertionError: expected SIB4_UPDATE_OK in 10s, actual SIB4 version unchanged (v12 -> v12)`,
      `[INFO] Teardown bts_sdk.cell.reset() completed`
    ].join('\n');
    return { ok: false, timedOut: false, exitCode: 1, durationSec: 3, rawLog, logSnippet: extractKeyLogWindow(rawLog), mockHint: 'DUT_FAIL' };
  }

  if (testCase.id === 'TC-007' && !testCase._resolvedSyncKnowledge) {
    const rawLog = [
      `[INFO] Connected to ${btsNode.host}`,
      `[INFO] Switching TDD pattern 8:2 -> 4:1`,
      `[ERROR] ERR_PHY_SYNC_0x4F: frame timing lost during slot switch`,
      `[INFO] Teardown completed`
    ].join('\n');
    return { ok: false, timedOut: false, exitCode: 1, durationSec: 3, rawLog, logSnippet: extractKeyLogWindow(rawLog), mockHint: 'UNKNOWN_CODE' };
  }

  if (testCase.id === 'TC-008' && testCase.triageRetries === 0) {
    const rawLog = [
      `[INFO] Connected to ${btsNode.host}`,
      `[ERROR] TypeError: setup_pdu() got unexpected keyword argument 'five_qi' (expected 'qi')`,
      `[INFO] Teardown completed`
    ].join('\n');
    return { ok: false, timedOut: false, exitCode: 1, durationSec: 2, rawLog, logSnippet: extractKeyLogWindow(rawLog), mockHint: 'SCRIPT_BUG' };
  }

  const rawLog = `[INFO] ${btsNode.host} PASS: ${testCase.expected_logs?.join(', ') || 'OK'}\n[INFO] Teardown bts_sdk.cell.reset() OK`;
  return { ok: true, timedOut: false, exitCode: 0, durationSec: 3, rawLog, logSnippet: extractKeyLogWindow(rawLog) };
}
