import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const cliPath = path.join(root, 'src', 'cli.js');
const examplePath = path.join(root, 'examples', 'cxl-scenario.json');

function runCli(args = []) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 30000,
  });
}

test('CLI 对内置示例输出完整中文文本报告', () => {
  const result = runCli([examplePath]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /CXL 内存状态验证报告/);
  assert.match(result.stdout, /全部设备均为软件模拟/);
  assert.match(result.stdout, /错误分配/);
  assert.match(result.stdout, /残留映射/);
  assert.match(result.stdout, /恢复顺序/);
  assert.match(result.stdout, /ALLOC-BAD-1/);
  assert.match(result.stdout, /MAP-OLD-1/);
  assert.match(result.stdout, /WRITEBACK_DRAIN_BEFORE_READD/);
});

test('CLI --json 写入报告并包含三类输出与全部时间片', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cxl-cli-'));
  const outPath = path.join(dir, 'report.json');

  const result = runCli([examplePath, '--json', outPath]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /JSON 报告已写入/);

  const report = JSON.parse(readFileSync(outPath, 'utf8'));
  assert.equal(report.simulated, true);
  assert.equal(report.scenario.tickCount, 13);
  assert.equal(report.timeline.length, 13);
  assert.equal(report.summary.erroneousAllocations, 2);
  assert.deepEqual(
    report.erroneousAllocations.map((item) => item.allocationId).sort(),
    ['ALLOC-BAD-1', 'ALLOC-OFFLINE-1'],
  );
  assert.equal(report.residualMappings.length, 1);
  assert.equal(report.residualMappings[0].mappingId, 'MAP-OLD-1');
  assert.equal(report.residualMappings[0].late, true);
  assert.equal(report.recoveryOrder.length, 7);
  assert.ok(report.recovery.violations.length >= 1);

  const t5 = report.timeline[5].decoders.DEC0;
  assert.ok(t5.isolationRanges.some((segment) => segment.reasons.includes('poison-spread')));
  assert.equal(report.timeline[6].decoders.DEC0.allocatablePageCount, 0);
});

test('CLI 无参数时运行内置示例，--strict 在发现问题时退出码为 1', () => {
  const demo = runCli();
  assert.equal(demo.status, 0, demo.stderr);
  assert.match(demo.stdout, /cxl-poison-migration-hotplug-incident/);

  const strict = runCli([examplePath, '--strict']);
  assert.equal(strict.status, 1);
});

test('CLI --help 显示用法且非法场景以退出码 2 报错', () => {
  const help = runCli(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /用法/);
  assert.match(help.stdout, /node --test/);

  const dir = mkdtempSync(path.join(tmpdir(), 'cxl-bad-'));
  const badPath = path.join(dir, 'bad.json');
  writeFileSync(badPath, JSON.stringify({
    name: 'bad',
    endpoints: [{ id: 'EP0' }],
    decoders: [{ id: 'D0', endpoint: 'GHOST', base: '0x0', size: '0x1000' }],
  }));

  const bad = runCli([badPath]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /场景校验失败|未知 endpoint/);
});
