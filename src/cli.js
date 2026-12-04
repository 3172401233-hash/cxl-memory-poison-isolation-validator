#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { verifyCxlMemory } from './engine.js';
import { formatText } from './format.js';
import { CxlScenarioError } from './ranges.js';

const DEFAULT_SCENARIO = fileURLToPath(new URL('../examples/cxl-scenario.json', import.meta.url));

function printUsage() {
  console.log(`CXL Memory Poison Isolation Validator（所有 CXL 设备均为模拟）

用法:
  node src/cli.js [scenario.json] [选项]

参数:
  scenario.json        场景输入文件；缺省使用内置 examples/cxl-scenario.json

选项:
  --json <path>        把完整 JSON 报告写入 <path>
  --format text|json   标准输出格式，默认 text（--json <path> 时默认仅输出摘要）
  --strict             报告 verdict=fail 时以退出码 1 结束（用于 CI）
  -h, --help           显示本帮助

示例:
  node src/cli.js examples/cxl-scenario.json
  node src/cli.js scenario.json --json report.json
  node --test`);
}

function parseArgs(argv) {
  const flags = { jsonOut: null, format: null, strict: false, help: false };
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '-h' || arg === '--help') {
      flags.help = true;
    } else if (arg === '--strict') {
      flags.strict = true;
    } else if (arg === '--json') {
      flags.jsonOut = argv[++index] ?? null;
    } else if (arg.startsWith('--json=')) {
      flags.jsonOut = arg.slice('--json='.length);
    } else if (arg === '--format') {
      flags.format = argv[++index] ?? 'text';
    } else if (arg.startsWith('--format=')) {
      flags.format = arg.slice('--format='.length);
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

async function main() {
  const { flags, positional } = parseArgs(process.argv.slice(2));
  if (flags.help) {
    printUsage();
    return;
  }
  const scenarioPath = positional[0] ?? DEFAULT_SCENARIO;
  let input;
  try {
    input = JSON.parse(await readFile(scenarioPath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') {
      console.error(`输入错误: 找不到场景文件 ${scenarioPath}`);
      process.exitCode = 2;
      return;
    }
    console.error(`输入错误: 无法读取/解析 ${scenarioPath}: ${error.message}`);
    process.exitCode = 2;
    return;
  }

  let report;
  try {
    report = verifyCxlMemory(input);
  } catch (error) {
    if (error instanceof CxlScenarioError) {
      console.error(`场景校验失败: ${error.message}`);
      process.exitCode = 2;
      return;
    }
    throw error;
  }

  if (flags.jsonOut) {
    await writeFile(flags.jsonOut, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`JSON 报告已写入: ${flags.jsonOut}`);
    console.log(`结论 ${report.verdict.toUpperCase()} | 错误分配 ${report.summary.erroneousAllocations} | ` +
      `残留映射 ${report.summary.residualMappings} | 恢复顺序违规 ${report.summary.recoveryViolations}`);
  }

  if (flags.format === 'json') {
    console.log(JSON.stringify(report, null, 2));
  } else if (!flags.jsonOut) {
    console.log(formatText(report));
  }

  if (flags.strict && report.verdict !== 'pass') {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`运行失败: ${error.stack ?? error.message}`);
  process.exit(1);
});
