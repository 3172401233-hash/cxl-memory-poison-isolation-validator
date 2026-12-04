import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyCxlMemory } from '../src/engine.js';
import { parseAddress } from '../src/ranges.js';

const PAGE_SIZE = 4096;
const pageAddr = (page) => `0x${(page * PAGE_SIZE).toString(16)}`;

function buildMigrationScenario() {
  return {
    name: 'migration-interrupt',
    pageSize: PAGE_SIZE,
    horizon: 7,
    endpoints: [{ id: 'EP0', state: 'online' }],
    decoders: [{ id: 'D0', endpoint: 'EP0', base: '0x0', size: pageAddr(32) }],
    poison: [
      { id: 'POI-M', decoder: 'D0', start: pageAddr(2), end: pageAddr(3), at: 2, severity: 'hard' },
    ],
    migrations: [
      {
        id: 'MIG-M',
        decoder: 'D0',
        source: { start: pageAddr(2), end: pageAddr(6) },
        destination: { start: pageAddr(16), end: pageAddr(20) },
        mappingId: 'MAP-M',
        startedAt: 1,
        progress: [
          { at: 2, pages: [pageAddr(5), pageAddr(19)] },
        ],
        interruptedAt: 3,
        interruptReason: 'poison-overlap-source',
      },
    ],
    writebacks: [],
    hotplug: [],
    mappings: [
      {
        id: 'MAP-M',
        owner: 'proc-a',
        decoder: 'D0',
        start: pageAddr(2),
        end: pageAddr(6),
        createdAt: 0,
        updatedAt: 6,
        action: 'unmap',
        migrationId: 'MIG-M',
      },
      {
        // 同一 poison 页在 t=2 当片就完成更新：t=2 起映射已失效，不应判为残留。
        id: 'MAP-TIMELY',
        owner: 'proc-a',
        decoder: 'D0',
        start: pageAddr(2),
        end: pageAddr(3),
        createdAt: 0,
        updatedAt: 2,
        action: 'unmap',
      },
      {
        // 健康区间且从未更新：没有危险交集，不属于残留映射。
        id: 'MAP-HEALTHY',
        owner: 'proc-a',
        decoder: 'D0',
        start: pageAddr(8),
        end: pageAddr(10),
        createdAt: 0,
      },
    ],
    allocations: [
      {
        id: 'ALLOC-M',
        at: 4,
        decoder: 'D0',
        start: pageAddr(2),
        end: pageAddr(6),
        owner: 'proc-b',
      },
    ],
  };
}

test('迁移遇 poison 中断：记录部分迁移与中断事件', () => {
  const report = verifyCxlMemory(buildMigrationScenario());

  assert.equal(report.migrations.length, 1);
  const migration = report.migrations[0];
  assert.equal(migration.migrationId, 'MIG-M');
  assert.equal(migration.status, 'interrupted');
  assert.equal(migration.interruptedAt, 3);
  assert.deepEqual(migration.migratedSourcePages, [5]);
  assert.deepEqual(migration.migratedDestinationPages, [19]);

  const interruptLog = report.migrationLog.find((entry) => entry.type === 'interrupt');
  assert.ok(interruptLog, 'migrationLog 应包含 interrupt 记录');
  assert.equal(interruptLog.t, 3);
  assert.equal(interruptLog.migrationId, 'MIG-M');

  assert.ok(report.findings.some((finding) => finding.code === 'MIGRATION_INTERRUPTED' && finding.severity === 'warning'));

  const t3Events = report.timeline[3].applied.map((event) => event.kind);
  assert.ok(t3Events.includes('migration-interrupted'));

  const t1Snapshot = report.timeline[1].decoders.D0;
  assert.equal(t1Snapshot.isolatedPageCount, 0, 'poison 尚未报告时不应隔离');
  const t2Snapshot = report.timeline[2].decoders.D0;
  assert.deepEqual(
    t2Snapshot.isolationRanges.flatMap((segment) =>
      Array.from({ length: segment.pages }, (_, index) => segment.start / PAGE_SIZE + index)),
    [2],
  );
});

test('旧映射晚更新被识别为残留映射并计算延迟', () => {
  const report = verifyCxlMemory(buildMigrationScenario());

  assert.equal(report.residualMappings.length, 1);
  const residual = report.residualMappings[0];
  assert.equal(residual.mappingId, 'MAP-M');
  assert.equal(residual.owner, 'proc-a');
  assert.equal(residual.firstDetectedAt, 2);
  assert.equal(residual.lastDetectedAt, 5);
  assert.equal(residual.updatedAt, 6);
  assert.equal(residual.dueAt, 3);
  assert.equal(residual.delayTicks, 3);
  assert.equal(residual.late, true);
  assert.equal(residual.status, 'updated-late');
  assert.equal(residual.resolvedAt, 6);
  assert.equal(residual.crossesHotplugRemove, false);
  assert.ok(residual.reasons.includes('poison'));
  assert.deepEqual(residual.hitTicks, [2, 3, 4, 5]);

  assert.ok(report.findings.some((finding) => finding.code === 'RESIDUAL_MAPPING' && finding.mappingId === 'MAP-M'));
});

test('同一物理范围被新进程分配时同时命中 poison 隔离与活跃旧映射', () => {
  const report = verifyCxlMemory(buildMigrationScenario());

  assert.equal(report.erroneousAllocations.length, 1);
  const allocation = report.erroneousAllocations[0];
  assert.equal(allocation.allocationId, 'ALLOC-M');
  assert.equal(allocation.at, 4);
  assert.ok(allocation.reasons.includes('poison'));
  assert.ok(allocation.reasons.includes('active-mapping'));

  const isolationViolation = allocation.violations.find((violation) => violation.kind === 'isolation');
  assert.ok(isolationViolation);
  assert.deepEqual(isolationViolation.range, {
    start: parseAddress(pageAddr(2)),
    end: parseAddress(pageAddr(3)),
    pages: 1,
  });
  const mappingViolation = allocation.violations.find((violation) => violation.kind === 'active-mapping');
  assert.ok(mappingViolation);
  assert.equal(mappingViolation.mappingId, 'MAP-M');
  assert.equal(mappingViolation.owner, 'proc-a');

  const t4 = report.timeline[4].decoders.D0;
  // 隔离 {2}；占用 {2,3,4,5}（错误分配+旧映射重叠）与 {8,9}（健康映射），并集 6 页。
  assert.equal(t4.allocatablePageCount, 26);
  assert.deepEqual(
    t4.allocatablePfns,
    [0, 1, 6, 7, ...Array.from({ length: 22 }, (_, index) => 10 + index)],
  );
});

test('迁移完成且映射按时切换时不产生残留映射', () => {
  const scenario = buildMigrationScenario();
  scenario.poison[0].at = 3;
  scenario.migrations[0].interruptedAt = null;
  scenario.migrations[0].completedAt = 2;
  scenario.migrations[0].progress = [{ at: 2, pages: [pageAddr(2), pageAddr(16), pageAddr(3), pageAddr(17), pageAddr(4), pageAddr(18), pageAddr(5), pageAddr(19)] }];
  scenario.mappings[0].updatedAt = 2;
  scenario.mappings[0].dueAt = 2;
  scenario.allocations = [];

  const report = verifyCxlMemory(scenario);
  assert.equal(report.migrations[0].status, 'completed');
  assert.equal(report.residualMappings.length, 0);
  assert.equal(report.erroneousAllocations.length, 0);
  assert.equal(report.verdict, 'pass');
});
