import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/**
 * 零模型静态门禁（Stage 3 前置硬防线）：
 * 1. Python 语法检查（若系统有 python）
 * 2. API 白名单强校验：拦截弱模型自己编造的 bts_sdk.* 接口
 * 3. 禁止模式校验：拦截 assert True / pytest.skip 等偷懒跳过行为
 * 4. 防篡改断言对比：修复代码时，不允许断言数量比上一版减少
 */
export function runStaticGate({ code, whitelistPath, previousCode = null, tempFilePath = null }) {
  const whitelist = JSON.parse(fs.readFileSync(whitelistPath, 'utf8'));
  const errors = [];

  // 1. 检查禁止模式（防止弱模型用 assert True 骗通过）
  for (const pat of whitelist.forbidden_patterns || []) {
    if (code.includes(pat)) {
      errors.push(`命中禁止偷懒写法: "${pat}"`);
    }
  }

  // 2. 提取所有 <sdk_prefix>.xxx.yyy 调用并核对白名单（前缀从配置动态读取，无需改代码）
  const sdkPrefix = (whitelist.sdk_prefix || 'bts_sdk').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const apiCallRegex = new RegExp(`\\b(${sdkPrefix}(?:\\.[a-zA-Z_][a-zA-Z0-9_]*)+)\\s*\\(`, 'g');
  const allowedSet = new Set(whitelist.allowed_apis || []);
  let match;
  while ((match = apiCallRegex.exec(code)) !== null) {
    const apiName = match[1];
    if (!allowedSet.has(apiName)) {
      errors.push(`调用了白名单之外的接口（疑似幻觉）: "${apiName}"`);
    }
  }

  // 3. 检查是否包含至少 1 条有效断言
  const countAssertions = (src) => {
    const asserts = (src.match(/\bassert\b/g) || []).length;
    const logAsserts = (src.match(/\bassert_contains\s*\(/g) || []).length;
    return asserts + logAsserts;
  };
  const currentAssertCount = countAssertions(code);
  if (currentAssertCount === 0) {
    errors.push('测试代码中未发现任何 assert 或 assert_contains 断言');
  }

  // 4. 修复轮次防篡改断言检查
  if (previousCode) {
    const prevAssertCount = countAssertions(previousCode);
    if (currentAssertCount < prevAssertCount) {
      errors.push(`检测到断言数量减少（修复前 ${prevAssertCount} 条 -> 修复后 ${currentAssertCount} 条），禁止通过删除断言来规避失败`);
    }
  }

  // 5. 检查 teardown/finally 清理习惯
  if (!code.includes('finally:')) {
    errors.push('缺少 finally 清理块（要求在 finally 中复位基站/释放连接防止污染下一条用例）');
  }

  // 6. 可选 Python 语法编译检查
  if (tempFilePath) {
    fs.mkdirSync(path.dirname(tempFilePath), { recursive: true });
    fs.writeFileSync(tempFilePath, code, 'utf8');
    const pyCheck = spawnSync('python', ['-m', 'py_compile', tempFilePath], { encoding: 'utf8' });
    if (pyCheck.status !== 0 && !pyCheck.error) {
      errors.push(`Python 语法错误: ${(pyCheck.stderr || pyCheck.stdout || '').trim()}`);
    }
  }

  return {
    passed: errors.length === 0,
    assertCount: currentAssertCount,
    errors
  };
}

// CLI 自检入口：node lib/static-gate.mjs --self-test
if (process.argv.includes('--self-test')) {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1')), '..');
  const whitelistPath = path.join(root, 'data/api_whitelist.json');
  const goodCode = fs.readFileSync(path.join(root, 'data/golden_examples/golden_attach.py'), 'utf8');
  const badCode = `import bts_sdk\ndef test_bad():\n    bts_sdk.magic_hallucinated_api()\n    assert True\n`;

  const r1 = runStaticGate({ code: goodCode, whitelistPath });
  const r2 = runStaticGate({ code: badCode, whitelistPath });
  console.log('[Self-Test] Golden code:', r1);
  console.log('[Self-Test] Hallucinated code:', r2);
  if (!r1.passed || r2.passed) process.exit(1);
}
