/**
 * DSH Cordis Plugin 骨架：bts-tools
 * ------------------------------------------------------------------
 * 作用：将确定性能力（基站联调执行、静态门禁校验、状态总线记账、知识库查询）
 * 暴露为 DSH 工具，供 Workflow 和 Subagent 直接调用，避免弱模型触碰底层连接细节。
 *
 * 注意：不同版本的 DSH 对 ctx.tools 注册方法的签名可能略有差异，
 * 请对照你本地 DSH 仓库中的内置 tool 插件（如 packages/tool-*）微调注册调用。
 */
import path from 'node:path';
import fs from 'node:fs';
import { StateBus } from '../../../lib/state-bus.mjs';
import { runStaticGate } from '../../../lib/static-gate.mjs';
import { runOnBaseStation } from '../../../lib/bts-adapter.mjs';

export const name = 'bts-tools';

export function apply(ctx: any, options: { projectRoot?: string } = {}) {
  const projectRoot = options.projectRoot || process.cwd();
  const config = JSON.parse(
    fs.readFileSync(path.join(projectRoot, 'config/pipeline.config.json'), 'utf8')
  );
  const bus = new StateBus(projectRoot, config);

  // 定义供 DSH 注册的确定性工具集合
  const toolDefs = [
    {
      name: 'bts_static_gate',
      description: '零模型静态门禁：检查测试代码语法、API 白名单与防篡改断言',
      execute: async (input: { code: string; previousCode?: string; tempFilePath?: string }) => {
        return runStaticGate({
          code: input.code,
          previousCode: input.previousCode,
          tempFilePath: input.tempFilePath,
          whitelistPath: path.resolve(projectRoot, config.paths.apiWhitelistFile)
        });
      }
    },
    {
      name: 'bts_execute_case',
      description: '调用现成基站登录与取日志代码执行单条用例，返回裁剪后的关键日志窗口',
      execute: async (input: { testCase: any; codePath: string; btsNode: any; mockMode?: boolean }) => {
        return runOnBaseStation({
          testCase: input.testCase,
          codePath: input.codePath,
          btsNode: input.btsNode,
          timeoutSec: config.limits.caseTimeoutSec,
          mockMode: Boolean(input.mockMode)
        });
      }
    },
    {
      name: 'bts_state_update',
      description: '写入流水线状态总线，同步刷新实时可视化看板并追加事件日志',
      execute: async (input: { action: string; payload: any }) => {
        bus.loadState();
        if (input.action === 'updateCase') {
          return bus.updateCase(input.payload.caseId, input.payload.patch, input.payload.traceLine);
        }
        if (input.action === 'raiseQuestion') {
          return bus.raiseQuestion(input.payload);
        }
        if (input.action === 'lockBts') {
          return bus.lockBts(input.payload.btsNodeId, input.payload.caseId);
        }
        if (input.action === 'unlockBts') {
          return bus.unlockBts(input.payload.btsNodeId, input.payload.caseId);
        }
        throw new Error(`Unsupported state action: ${input.action}`);
      }
    }
  ];

  // 兼容挂载到 ctx.tools（请按本地 DSH 的 ctx.tools API 确认 register / provide 方法名）
  if (ctx?.tools?.register) {
    for (const def of toolDefs) {
      ctx.tools.register(def);
    }
  } else {
    console.log('[bts-tools] Plugin loaded. Exported tool definitions:', toolDefs.map(t => t.name));
  }
}
