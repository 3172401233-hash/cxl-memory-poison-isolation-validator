import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyCxlMemory } from '../src/engine.js';
import { CxlScenarioError } from '../src/ranges.js';

const PAGE_SIZE = 4096;
const pageAddr = (page) => `0x${(page * PAGE_SIZE).toString(16)}`;

function buildScenario(overrides = {}) {
  return {
    name: 'poison-unit',
    pageSize: PAGE_SIZE,
    horizon: 4,
    endpoints: [{ id: 'EP0', name: 'simulated-endpoint', state: 'online' }],
    decoders: [{ id: 'D0', endpoint: 'EP0', base: '0x0', size: pageAddr(16) }],
    poison: [],
    migrations: [],
    writebacks: [],
    hotplug: [],
    mappings: [],
    allocations: [],
    ...overrides,
  };
}

function isolationPageSet(snapshot) {
  const pages = new Set();
  for (const segment of snapshot.isolationRanges) {
    for (let address = segment.start; address < segment.end; address += PAGE_SIZE) {
      pages.add(address / PAGE_SIZE);
    }
  }
  return pages;
}

test('poison 报告与扩散逐时间片扩大隔离范围', () => {
  const scenario = buildScenario({
    poison: [
      {
        id: 'POI-1',
        decoder: 'D0',
        start: pageAddr(1),
        end: pageAddr(2),
        at: 1,
        severity: 'hard',
        spreadPagesPerTick: 1,
        maxExtraPages: 2,
      },
    ],
    allocations: [
      { id: 'ALLOC-POISON', at: 2, decoder: 'D0', start: pageAddr(1), end: pageAddr(2), owner: 'proc-bad' },
      { id: 'ALLOC-OK', at: 2, decoder: 'D0', start: pageAddr(5), end: pageAddr(6), owner: 'proc-good' },
    ],
  });

  const report = verifyCxlMemory(scenario);

  assert.equal(report.summary.ticks, 5);
  assert.deepEqual([...isolationPageSet(report.timeline[1].decoders.D0)], [1]);
  assert.deepEqual([...isolationPageSet(report.timeline[2].decoders.D0)], [1, 2]);
  assert.deepEqual([...isolationPageSet(report.timeline[3].decoders.D0)], [1, 2, 3]);
  assert.deepEqual([...isolationPageSet(report.timeline[4].decoders.D0)], [1, 2, 3]);

  const spreadSegment = report.timeline[3].decoders.D0.isolationRanges.find((segment) =>
    segment.reasons.includes('poison-spread'));
  assert.ok(spreadSegment, 't=3 应出现 poison-spread 隔离段');
  assert.equal(spreadSegment.pages, 2);
  assert.ok(spreadSegment.refs.includes('POI-1'));

  const t1 = report.timeline[1].decoders.D0;
  assert.equal(t1.allocatablePageCount, 15);
  assert.deepEqual(t1.allocatablePfns, Array.from({ length: 15 }, (_, index) => (index < 1 ? index : index + 1)));

  const t2 = report.timeline[2].decoders.D0;
  assert.equal(t2.allocatablePageCount, 13);
  assert.deepEqual(t2.allocatablePfns, [0, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);

  assert.equal(report.erroneousAllocations.length, 1);
  const bad = report.erroneousAllocations[0];
  assert.equal(bad.allocationId, 'ALLOC-POISON');
  assert.ok(bad.reasons.includes('poison'));
  assert.equal(bad.violations[0].kind, 'isolation');
  assert.equal(bad.violations[0].range.pages, 1);

  const allocEvent = report.timeline[2].applied.find((event) => event.id === 'ALLOC-OK');
  assert.equal(allocEvent.result, 'ok');
  assert.equal(report.findings.some((finding) => finding.code === 'ERRONEOUS_ALLOCATION'), true);
});

test('无扩散的静态 poison 持续隔离同一页', () => {
  const scenario = buildScenario({
    horizon: 2,
    poison: [
      { id: 'POI-STATIC', decoder: 'D0', start: pageAddr(7), end: pageAddr(8), at: 0, severity: 'hard' },
    ],
    allocations: [
      { id: 'ALLOC-7', at: 1, decoder: 'D0', start: pageAddr(7), end: pageAddr(8), owner: 'proc-x' },
    ],
  });

  const report = verifyCxlMemory(scenario);
  assert.deepEqual([...isolationPageSet(report.timeline[0].decoders.D0)], [7]);
  assert.deepEqual([...isolationPageSet(report.timeline[2].decoders.D0)], [7]);
  assert.equal(report.erroneousAllocations[0].allocationId, 'ALLOC-7');
  assert.equal(report.summary.residualMappings, 0);
});

test('输入引用未知 decoder 或非法范围时抛出校验错误', () => {
  const unknownDecoder = buildScenario({
    allocations: [{ id: 'X', at: 1, decoder: 'NOPE', start: pageAddr(0), end: pageAddr(1), owner: 'p' }],
  });
  assert.throws(() => verifyCxlMemory(unknownDecoder), CxlScenarioError);

  const badRange = buildScenario({
    poison: [{ id: 'P', decoder: 'D0', start: pageAddr(3), end: pageAddr(2), at: 0 }],
  });
  assert.throws(() => verifyCxlMemory(badRange), /end 必须大于 start/);
});
