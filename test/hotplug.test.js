import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyCxlMemory } from '../src/engine.js';

const PAGE_SIZE = 4096;
const pageAddr = (page) => `0x${(page * PAGE_SIZE).toString(16)}`;

function hotplugScenario(overrides = {}) {
  return {
    name: 'hotplug-unit',
    pageSize: PAGE_SIZE,
    horizon: 7,
    endpoints: [{ id: 'EP-H', name: 'simulated-cxl-endpoint', state: 'online' }],
    decoders: [{ id: 'D-H', endpoint: 'EP-H', base: '0x0', size: pageAddr(16) }],
    poison: [],
    migrations: [],
    writebacks: [],
    hotplug: [],
    mappings: [],
    allocations: [],
    ...overrides,
  };
}

function isolatedPages(snapshot) {
  const pages = new Set();
  for (const segment of snapshot.isolationRanges) {
    for (let address = segment.start; address < segment.end; address += PAGE_SIZE) {
      pages.add(address / PAGE_SIZE);
    }
  }
  return pages;
}

test('热拔后整个 decoder 隔离且可分配页归零，恢复链顺序正确', () => {
  const report = verifyCxlMemory(hotplugScenario({
    poison: [
      { id: 'POI-H', decoder: 'D-H', start: pageAddr(10), end: pageAddr(11), at: 0, reverifiedAt: 5 },
    ],
    writebacks: [
      {
        id: 'WB-H',
        decoder: 'D-H',
        range: { start: pageAddr(4), end: pageAddr(6) },
        startedAt: 0,
        completedAt: 1,
        progress: [{ at: 1, pages: [pageAddr(4), pageAddr(5)] }],
      },
    ],
    hotplug: [
      { id: 'HP-R', at: 2, endpoint: 'EP-H', action: 'remove', reason: 'simulated-remove' },
      { id: 'HP-A', at: 4, endpoint: 'EP-H', action: 'add', reason: 'simulated-readd' },
      { id: 'HP-C', at: 5, endpoint: 'EP-H', action: 'recover-complete', reason: 'simulated-recovery-done' },
    ],
    allocations: [
      { id: 'ALLOC-AFTER-REC', at: 5, decoder: 'D-H', start: pageAddr(8), end: pageAddr(9), owner: 'proc-x' },
    ],
  }));

  const t2 = report.timeline[2].decoders['D-H'];
  assert.equal(t2.endpointState, 'removed');
  assert.deepEqual([...isolatedPages(t2)], Array.from({ length: 16 }, (_, index) => index));
  assert.equal(t2.allocatablePageCount, 0);

  assert.equal(report.timeline[3].decoders['D-H'].endpointState, 'removed');
  assert.equal(report.timeline[3].decoders['D-H'].allocatablePageCount, 0);

  const t4 = report.timeline[4].decoders['D-H'];
  assert.equal(t4.endpointState, 'online');
  assert.deepEqual([...isolatedPages(t4)], [10], '重新接入后仍保留 poison 隔离');
  assert.equal(t4.allocatablePageCount, 15);

  const t5 = report.timeline[5].decoders['D-H'];
  assert.equal(t5.endpointState, 'online');
  assert.equal(t5.recovered, true);
  assert.equal(t5.allocatablePageCount, 14, 'poison 页与恢复后分配页均不可再分配');

  assert.equal(report.hotplugEvents.length, 3);
  assert.equal(report.hotplugEvents[0].resultingState, 'removed');
  assert.equal(
    report.findings.some((finding) => finding.code === 'HOT_REMOVE_WRITEBACK_PENDING'),
    false,
    '写回在热拔前已排空，不应报告未完成写回',
  );

  assert.equal(report.summary.recoveryViolations, 0);
  assert.equal(report.verdict, 'pass');

  const steps = Object.fromEntries(report.recoveryOrder.map((step) => [step.key, step]));
  assert.equal(steps.quiesce.at, 2);
  assert.equal(steps.drain_writeback.at, 1);
  assert.equal(steps.drain_writeback.status, 'done');
  assert.equal(steps.readd_endpoint.at, 4);
  assert.equal(steps.verify_poison.at, 5);
  assert.equal(steps.verify_poison.status, 'done');
  assert.equal(steps.reopen_allocator.at, 5);
  assert.equal(steps.reopen_allocator.status, 'done');

  const ranks = report.recoveryOrder.map((step) => step.rank);
  assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b));
});

test('部分写回在热拔时未排空：标记 pending 页并产出不安全热拔发现', () => {
  const report = verifyCxlMemory(hotplugScenario({
    horizon: 7,
    writebacks: [
      {
        id: 'WB-PARTIAL',
        decoder: 'D-H',
        range: { start: pageAddr(4), end: pageAddr(6) },
        startedAt: 0,
        completedAt: 6,
        progress: [
          { at: 1, pages: [pageAddr(4)] },
          { at: 6, pages: [pageAddr(5)] },
        ],
      },
    ],
    hotplug: [
      { id: 'HP-R', at: 2, endpoint: 'EP-H', action: 'remove' },
      { id: 'HP-A', at: 4, endpoint: 'EP-H', action: 'add' },
      { id: 'HP-C', at: 7, endpoint: 'EP-H', action: 'recover-complete' },
    ],
    allocations: [
      { id: 'ALLOC-OFFLINE', at: 3, decoder: 'D-H', start: pageAddr(8), end: pageAddr(9), owner: 'proc-y' },
    ],
  }));

  const t1 = report.timeline[1].decoders['D-H'];
  assert.deepEqual([...isolatedPages(t1)], [5], '仅未刷回的第 5 页进入 writeback-pending 隔离');
  assert.equal(t1.writebacks[0].flushedPages, 1);
  assert.equal(t1.writebacks[0].pendingPages, 1);
  assert.equal(t1.writebacks[0].complete, false);

  const removeEvent = report.hotplugEvents.find((event) => event.action === 'remove');
  assert.ok(removeEvent.pendingWritebacks);
  assert.equal(removeEvent.pendingWritebacks[0].writebackId, 'WB-PARTIAL');
  assert.equal(removeEvent.pendingWritebacks[0].pendingPages, 1);
  assert.ok(report.findings.some((finding) => finding.code === 'HOT_REMOVE_WRITEBACK_PENDING' && finding.severity === 'error'));

  assert.equal(report.erroneousAllocations.length, 1);
  assert.equal(report.erroneousAllocations[0].allocationId, 'ALLOC-OFFLINE');
  assert.ok(report.erroneousAllocations[0].reasons.includes('device-offline'));

  const t6 = report.timeline[6].decoders['D-H'];
  assert.equal(t6.writebacks[0].complete, true);
  assert.equal(t6.isolatedPageCount, 0, '写回排空且设备已在线后，pending 隔离消失');
});

test('恢复顺序违规：先热插入再排空写回会被检出', () => {
  const report = verifyCxlMemory(hotplugScenario({
    writebacks: [
      {
        id: 'WB-LATE',
        decoder: 'D-H',
        range: { start: pageAddr(4), end: pageAddr(5) },
        startedAt: 0,
        completedAt: 6,
        progress: [{ at: 6, pages: [pageAddr(4)] }],
      },
    ],
    hotplug: [
      { id: 'HP-R', at: 2, endpoint: 'EP-H', action: 'remove' },
      { id: 'HP-A', at: 4, endpoint: 'EP-H', action: 'add' },
      { id: 'HP-C', at: 7, endpoint: 'EP-H', action: 'recover-complete' },
    ],
  }));

  assert.equal(report.verdict, 'fail');
  const inversion = report.recovery.violations.find(
    (violation) => violation.code === 'RECOVERY_ORDER_INVERSION' && violation.rule === 'WRITEBACK_DRAIN_BEFORE_READD',
  );
  assert.ok(inversion, '应检出 drain_writeback 晚于 readd_endpoint 的顺序倒置');
  assert.equal(inversion.firstAt, 6);
  assert.equal(inversion.secondAt, 4);
  assert.equal(inversion.firstStep, 'drain_writeback');
  assert.equal(inversion.secondStep, 'readd_endpoint');

  const drainStep = report.recoveryOrder.find((step) => step.key === 'drain_writeback');
  const readdStep = report.recoveryOrder.find((step) => step.key === 'readd_endpoint');
  assert.equal(drainStep.at, 6);
  assert.equal(readdStep.at, 4);

  assert.ok(report.findings.some((finding) => finding.code === 'RECOVERY_ORDER_INVERSION'));
});

test('remove-request 使 decoder 进入 removing 隔离状态', () => {
  const report = verifyCxlMemory(hotplugScenario({
    hotplug: [
      { id: 'HP-REQ', at: 1, endpoint: 'EP-H', action: 'remove-request' },
      { id: 'HP-REMOVE', at: 2, endpoint: 'EP-H', action: 'remove' },
    ],
  }));

  assert.equal(report.timeline[1].decoders['D-H'].endpointState, 'removing');
  assert.deepEqual([...isolatedPages(report.timeline[1].decoders['D-H'])], Array.from({ length: 16 }, (_, i) => i));
  assert.equal(report.timeline[2].decoders['D-H'].endpointState, 'removed');
});
