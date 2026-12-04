import { normalizeScenario } from './normalize.js';
import {
  intersectRanges,
  mergeIntervals,
  pfnSegmentsToByteSegments,
  segmentReasoned,
  subtractIntervals,
} from './ranges.js';

const TOOL_NAME = 'cxl-memory-poison-isolation-validator';
const TOOL_VERSION = '1.0.0';

// 触发“残留映射”判定的隔离原因（瞬时写回 pending 不属于映射失效）。
const MAPPING_HAZARD_REASONS = new Set([
  'poison',
  'poison-spread',
  'device-offline',
  'device-removing',
  'device-recovering',
]);

export function poisonExtent(poison, tick, decoder) {
  if (tick < poison.at) return null;
  if (poison.clearedAt !== null && tick >= poison.clearedAt) return null;
  const elapsed = tick - poison.at;
  const extraPages = Math.min(poison.maxExtraPages, Math.floor(elapsed * poison.spreadPagesPerTick));
  const pfnStart = poison.range.pfnStart;
  const baseEnd = poison.range.pfnEnd;
  const pfnEnd = Math.min(decoder.pfnEnd, baseEnd + extraPages);
  return { pfnStart, baseEnd, pfnEnd, extraPages: Math.max(0, pfnEnd - baseEnd) };
}

// 返回某写回记录在 tick 时刻已刷回设备的 PFN 集合（兼容显式 pages 与累计 flushedPages）。
export function writebackFlushedPfns(writeback, tick) {
  const flushed = new Set();
  for (const entry of writeback.progress) {
    if (entry.at > tick) continue;
    for (const pfn of entry.pfns) {
      if (pfn >= writeback.range.pfnStart && pfn < writeback.range.pfnEnd) flushed.add(pfn);
    }
    if (entry.flushedPages !== null) {
      const count = Math.min(entry.flushedPages, writeback.range.pages);
      for (let offset = 0; offset < count; offset += 1) {
        flushed.add(writeback.range.pfnStart + offset);
      }
    }
  }
  if (writeback.completedAt !== null && tick >= writeback.completedAt) {
    for (let offset = 0; offset < writeback.range.pages; offset += 1) {
      flushed.add(writeback.range.pfnStart + offset);
    }
  }
  return flushed;
}

export function writebackStatus(writeback, tick) {
  const started = tick >= writeback.startedAt;
  const flushed = started ? writebackFlushedPfns(writeback, tick) : new Set();
  const pendingPfns = [];
  for (let pfn = writeback.range.pfnStart; pfn < writeback.range.pfnEnd; pfn += 1) {
    if (!flushed.has(pfn)) pendingPfns.push(pfn);
  }
  return {
    id: writeback.id,
    started,
    totalPages: writeback.range.pages,
    flushedPages: flushed.size,
    pendingPages: pendingPfns.length,
    pendingPfns,
    complete: pendingPfns.length === 0,
  };
}

// 推断写回全部落盘的最早 tick；无法完成时返回 null。
export function writebackCompletionTime(writeback) {
  if (writeback.completedAt !== null) return writeback.completedAt;
  const ticks = [...new Set(writeback.progress.map((entry) => entry.at))].sort((a, b) => a - b);
  for (const tick of ticks) {
    if (writebackStatus(writeback, tick).complete) return tick;
  }
  return null;
}

export function migrationStatusAt(migration, tick) {
  if (tick < migration.startedAt) return 'pending';
  if (migration.completedAt !== null && tick >= migration.completedAt) return 'completed';
  if (migration.interruptedAt !== null && tick >= migration.interruptedAt) return 'interrupted';
  return 'active';
}

function byteRange(range) {
  return { start: range.start, end: range.end, pages: range.pages };
}

function addFinding(findings, code, severity, message, extra = {}) {
  findings.push({ code, severity, message, ...extra });
}

// 计算恢复顺序：规范化安全恢复链的步骤、实际时间戳与顺序违规。
function buildRecoveryOrder(scenario, context) {
  const { residualMappings, migrationStates, hotplugEvents, finalEndpointState } = context;
  const hotplugs = scenario.hotplug;

  const removeEvents = hotplugs.filter((event) => event.action === 'remove' || event.action === 'remove-request');
  const readdEvents = hotplugs.filter((event) => event.action === 'add' || event.action === 'recover-start');
  const completeEvents = hotplugs.filter((event) => event.action === 'recover-complete');

  const affectedEndpointIds = new Set(removeEvents.map((event) => event.endpointId));
  if (affectedEndpointIds.size === 0) scenario.endpoints.forEach((endpoint) => affectedEndpointIds.add(endpoint.id));
  const affectedDecoderIds = new Set(
    scenario.decoders.filter((decoder) => affectedEndpointIds.has(decoder.endpointId)).map((decoder) => decoder.id),
  );

  const affectedWritebacks = scenario.writebacks.filter((writeback) => affectedDecoderIds.has(writeback.decoderId));
  const drainTimes = affectedWritebacks.map((writeback) => writebackCompletionTime(writeback));
  const drainAt = drainTimes.some((time) => time === null) ? null : Math.max(...drainTimes, 0);
  const drainDone = affectedWritebacks.length > 0 && drainAt !== null;

  const affectedResidual = residualMappings.filter((mapping) => affectedDecoderIds.has(mapping.decoderId));
  const mappingUpdateTimes = affectedResidual.map((mapping) => mapping.updatedAt).filter((time) => time !== null);
  const mappingUpdateAt = mappingUpdateTimes.length > 0 ? Math.max(...mappingUpdateTimes) : null;
  const mappingsResolved = affectedResidual.every((mapping) => mapping.updatedAt !== null);

  const affectedPoison = scenario.poison.filter((record) => affectedDecoderIds.has(record.decoderId));
  const verifyTimes = affectedPoison.map((record) => record.reverifiedAt).filter((time) => time !== null);
  const verifyAt = verifyTimes.length > 0 ? Math.min(...verifyTimes) : null;
  const poisonVerified = affectedPoison.length > 0 && affectedPoison.every((record) => record.reverifiedAt !== null);

  const affectedMigrations = migrationStates.filter((migration) => affectedDecoderIds.has(migration.decoderId));
  const pendingMigrations = affectedMigrations.filter((migration) => migration.status === 'interrupted' || migration.status === 'active' || migration.status === 'pending');
  const resumeTimes = affectedMigrations
    .map((migration) => scenario.migrations.find((record) => record.id === migration.migrationId))
    .map((record) => record.resumedAt ?? record.completedAt)
    .filter((time) => time !== null);
  const resumeAt = resumeTimes.length > 0 ? Math.max(...resumeTimes) : null;

  const quiesceAt = removeEvents.length > 0 ? Math.min(...removeEvents.map((event) => event.at)) : null;
  const readdAt = readdEvents.length > 0 ? Math.min(...readdEvents.map((event) => event.at)) : null;
  const recoverCompleteAt = completeEvents.length > 0 ? Math.min(...completeEvents.map((event) => event.at)) : null;
  const reopenAt = recoverCompleteAt ?? readdAt;
  const endpointOnlineAtHorizon = [...affectedEndpointIds].every((id) => finalEndpointState.get(id) === 'online');

  const step = (rank, key, title, at, status, evidence) => ({ rank, key, title, at, status, evidence });
  const order = [
    step(10, 'quiesce', '停止新分配并完成热拔静稳', quiesceAt, quiesceAt !== null ? 'done' : 'pending', removeEvents.map((event) => event.id)),
    step(
      20, 'drain_writeback', '排空未完成缓存写回并刷新缓存', drainAt,
      affectedWritebacks.length === 0 ? 'not-required' : drainDone ? 'done' : 'pending',
      affectedWritebacks.map((writeback) => writeback.id),
    ),
    step(30, 'readd_endpoint', '端点重新上电 / 热插入', readdAt, readdAt !== null ? 'done' : 'pending', readdEvents.map((event) => event.id)),
    step(
      40, 'verify_poison', '重读 poison 列表并复核隔离范围', verifyAt,
      affectedPoison.length === 0 ? 'not-required' : poisonVerified ? 'done' : 'pending',
      affectedPoison.map((record) => record.id),
    ),
    step(
      50, 'update_mappings', '更新或拆除残留旧映射', mappingUpdateAt,
      affectedResidual.length === 0 ? 'not-required' : mappingsResolved ? 'done' : 'pending',
      affectedResidual.map((mapping) => mapping.mappingId),
    ),
    step(
      60, 'resume_migration', '恢复中断的页面迁移', resumeAt,
      affectedMigrations.length === 0 ? 'not-required' : pendingMigrations.length === 0 ? 'done' : 'pending',
      affectedMigrations.map((migration) => migration.migrationId),
    ),
    step(
      70, 'reopen_allocator', '确认隔离范围后重新开放分配', reopenAt,
      reopenAt !== null && endpointOnlineAtHorizon ? 'done' : 'pending',
      completeEvents.map((event) => event.id),
    ),
  ];

  // 安全恢复链上的严格先后约束（rank 越小越先）。
  const precedenceRules = [
    ['drain_writeback', 'readd_endpoint', 'WRITEBACK_DRAIN_BEFORE_READD', '必须先排空缓存写回，再热插入端点'],
    ['readd_endpoint', 'verify_poison', 'READD_BEFORE_POISON_VERIFY', '必须先重新接入端点，才能重读 poison 列表'],
    ['verify_poison', 'reopen_allocator', 'POISON_VERIFY_BEFORE_REOPEN', '必须先复核 poison 隔离，才能重新开放分配'],
    ['update_mappings', 'reopen_allocator', 'MAPPINGS_UPDATED_BEFORE_REOPEN', '必须先处理残留映射，再重新开放分配'],
    ['drain_writeback', 'reopen_allocator', 'WRITEBACK_DRAIN_BEFORE_REOPEN', '写回未排空时不得重新开放分配'],
  ];
  const byKey = new Map(order.map((item) => [item.key, item]));
  const violations = [];
  for (const [firstKey, secondKey, code, message] of precedenceRules) {
    const first = byKey.get(firstKey);
    const second = byKey.get(secondKey);
    if (!first || !second) continue;
    if (first.status === 'not-required' || second.status === 'not-required') continue;
    if (first.at !== null && second.at !== null && first.at > second.at) {
      violations.push({
        code: 'RECOVERY_ORDER_INVERSION',
        rule: code,
        severity: 'error',
        message: `${message}：${first.title} 在 t=${first.at}，${second.title} 在 t=${second.at}`,
        firstStep: firstKey,
        secondStep: secondKey,
        firstAt: first.at,
        secondAt: second.at,
      });
    } else if (second.status === 'done' && first.status === 'pending') {
      violations.push({
        code: 'RECOVERY_PREREQUISITE_PENDING',
        rule: code,
        severity: 'error',
        message: `${message}：${second.title} 已在 t=${second.at} 完成，但前置步骤「${first.title}」仍未完成`,
        firstStep: firstKey,
        secondStep: secondKey,
        firstStatus: first.status,
        secondAt: second.at,
      });
    }
  }

  // 实际恢复相关事件序列（按时间排序）。
  const sequence = [];
  for (const event of hotplugs) {
    sequence.push({ t: event.at, kind: `hotplug:${event.action}`, ref: event.id, endpointId: event.endpointId, label: `${event.endpointId} ${event.rawAction}` });
  }
  for (const writeback of affectedWritebacks) {
    const at = writebackCompletionTime(writeback);
    if (at !== null) sequence.push({ t: at, kind: 'writeback:drained', ref: writeback.id, label: `${writeback.id} 写回排空` });
  }
  for (const mapping of affectedResidual) {
    if (mapping.updatedAt !== null) {
      sequence.push({ t: mapping.updatedAt, kind: `mapping:${mapping.action}`, ref: mapping.mappingId, label: `${mapping.mappingId} ${mapping.action}` });
    }
  }
  for (const migration of affectedMigrations) {
    const record = scenario.migrations.find((item) => item.id === migration.migrationId);
    if (record?.resumedAt !== null && record?.resumedAt !== undefined) {
      sequence.push({ t: record.resumedAt, kind: 'migration:resumed', ref: migration.migrationId, label: `${migration.migrationId} 恢复迁移` });
    }
    if (migration.status === 'completed' && migration.terminalAt !== null) {
      sequence.push({ t: migration.terminalAt, kind: 'migration:completed', ref: migration.migrationId, label: `${migration.migrationId} 迁移完成` });
    }
  }
  sequence.sort((a, b) => (a.t - b.t) || a.kind.localeCompare(b.kind));

  return { order, sequence, violations };
}

/**
 * 验证 CXL 内存场景。输入为 JSON 场景对象（结构见 README），
 * 返回每个时间片的隔离范围/可分配页以及错误分配、残留映射、恢复顺序。
 * 本工具不接触任何真实硬件：所有 endpoint/decoder/事件均为模拟数据。
 */
export function verifyCxlMemory(input) {
  const scenario = normalizeScenario(input);
  const pageSize = scenario.pageSize;
  const horizon = scenario.horizon;
  const enumerateLimit = scenario.options.enumerateLimit ?? 4096;

  const decoderById = new Map(scenario.decoders.map((decoder) => [decoder.id, decoder]));
  const migrationById = new Map(scenario.migrations.map((migration) => [migration.id, migration]));

  const endpointState = new Map(
    scenario.endpoints.map((endpoint) => [endpoint.id, { state: endpoint.state, recovered: false, recoveredAt: null }]),
  );
  const finalEndpointState = new Map();

  const findings = [];
  const timeline = [];
  const erroneousAllocations = [];
  const migrationLog = [];
  const hotplugEvents = [];
  const seenAllocations = [];

  for (let tick = 0; tick <= horizon; tick += 1) {
    const applied = [];

    // 阶段 10：poison 报告 / 清除（扩散范围由纯函数按 tick 推导）。
    for (const poison of scenario.poison) {
      if (poison.at === tick) {
        applied.push({ kind: 'poison-reported', id: poison.id, severity: poison.severity, at: tick });
        addFinding(findings, 'POISON_REPORTED', poison.severity === 'hard' ? 'error' : 'warning',
          `decoder ${poison.decoderId} 在 t=${tick} 报告 ${poison.severity} poison：${poison.id}`,
          { at: tick, poisonId: poison.id, decoderId: poison.decoderId });
      }
      if (poison.clearedAt === tick) {
        applied.push({ kind: 'poison-cleared', id: poison.id, at: tick });
        addFinding(findings, 'POISON_CLEARED', 'info', `poison ${poison.id} 在 t=${tick} 被清除`, { at: tick, poisonId: poison.id });
      }
      const current = poisonExtent(poison, tick, decoderById.get(poison.decoderId));
      const previous = tick > 0 ? poisonExtent(poison, tick - 1, decoderById.get(poison.decoderId)) : null;
      if (current && previous && current.pfnEnd > previous.pfnEnd) {
        const grownPages = current.pfnEnd - previous.pfnEnd;
        applied.push({ kind: 'poison-spread', id: poison.id, grownPages, extentPages: current.pfnEnd - current.pfnStart, at: tick });
        addFinding(findings, 'POISON_SPREAD', 'warning',
          `poison ${poison.id} 在 t=${tick} 扩散 ${grownPages} 页，当前覆盖 ${current.pfnEnd - current.pfnStart} 页`,
          { at: tick, poisonId: poison.id, grownPages });
      }
    }

    // 阶段 20：缓存写回进度。
    for (const writeback of scenario.writebacks) {
      if (writeback.startedAt === tick) {
        applied.push({ kind: 'writeback-start', id: writeback.id, at: tick });
      }
      for (const progress of writeback.progress) {
        if (progress.at === tick) {
          const status = writebackStatus(writeback, tick);
          applied.push({ kind: 'writeback-progress', id: writeback.id, flushedPages: status.flushedPages, pendingPages: status.pendingPages, at: tick });
        }
      }
      if (writeback.completedAt === tick) {
        applied.push({ kind: 'writeback-complete', id: writeback.id, at: tick });
        addFinding(findings, 'WRITEBACK_DRAINED', 'info', `写回 ${writeback.id} 在 t=${tick} 全部排空`, { at: tick, writebackId: writeback.id });
      }
    }

    // 阶段 30：页面迁移状态机与进度。
    for (const migration of scenario.migrations) {
      if (migration.startedAt === tick) {
        applied.push({ kind: 'migration-start', id: migration.id, at: tick });
        migrationLog.push({ t: tick, migrationId: migration.id, type: 'start' });
      }
      for (const progress of migration.progress) {
        if (progress.at === tick) {
          applied.push({ kind: 'migration-progress', id: migration.id, migratedPages: progress.pfns.length, at: tick });
          migrationLog.push({ t: tick, migrationId: migration.id, type: 'progress', pages: [...progress.pfns] });
        }
      }
      if (migration.completedAt === tick) {
        applied.push({ kind: 'migration-complete', id: migration.id, at: tick });
        migrationLog.push({ t: tick, migrationId: migration.id, type: 'complete' });
        addFinding(findings, 'MIGRATION_COMPLETED', 'info', `迁移 ${migration.id} 在 t=${tick} 完成`, { at: tick, migrationId: migration.id });
      }
      if (migration.interruptedAt === tick) {
        applied.push({ kind: 'migration-interrupted', id: migration.id, reason: migration.interruptedReason, at: tick });
        migrationLog.push({ t: tick, migrationId: migration.id, type: 'interrupt', reason: migration.interruptedReason });
        addFinding(findings, 'MIGRATION_INTERRUPTED', 'warning',
          `迁移 ${migration.id} 在 t=${tick} 中断${migration.interruptedReason ? `：${migration.interruptedReason}` : ''}，仅部分页面已迁移`,
          { at: tick, migrationId: migration.id, reason: migration.interruptedReason });
      }
      if (migration.resumedAt === tick) {
        applied.push({ kind: 'migration-resumed', id: migration.id, at: tick });
        migrationLog.push({ t: tick, migrationId: migration.id, type: 'resume' });
      }
    }

    // 阶段 40：hotplug / endpoint 状态迁移。
    for (const event of scenario.hotplug) {
      if (event.at !== tick) continue;
      const state = endpointState.get(event.endpointId);
      let resultingState = state.state;
      if (event.action === 'remove' || event.action === 'remove-request') {
        resultingState = event.action === 'remove' ? 'removed' : 'removing';
      } else if (event.action === 'add') {
        resultingState = 'online';
      } else if (event.action === 'recover-start') {
        resultingState = 'recovering';
      } else if (event.action === 'recover-complete') {
        resultingState = 'online';
        state.recovered = true;
        state.recoveredAt = tick;
      }
      state.state = resultingState;
      applied.push({ kind: 'hotplug', id: event.id, action: event.rawAction, endpointId: event.endpointId, resultingState, at: tick });
      hotplugEvents.push({
        id: event.id, at: tick, endpointId: event.endpointId, action: event.action, rawAction: event.rawAction,
        reason: event.reason, resultingState,
      });

      if (event.action === 'remove' || event.action === 'remove-request') {
        const endpointDecoders = scenario.decoders.filter((decoder) => decoder.endpointId === event.endpointId);
        const pending = [];
        const activeMappings = [];
        for (const decoder of endpointDecoders) {
          for (const writeback of scenario.writebacks.filter((wb) => wb.decoderId === decoder.id)) {
            const status = writebackStatus(writeback, tick);
            if (!status.complete) {
              pending.push({ writebackId: writeback.id, pendingPages: status.pendingPages, pendingPfns: status.pendingPfns });
            }
          }
          for (const mapping of scenario.mappings.filter((mapping) => mapping.decoderId === decoder.id)) {
            const active = mapping.createdAt <= tick && (mapping.updatedAt === null || tick < mapping.updatedAt);
            if (active) activeMappings.push(mapping.id);
          }
        }
        if (pending.length > 0) {
          hotplugEvents[hotplugEvents.length - 1].pendingWritebacks = pending;
          addFinding(findings, 'HOT_REMOVE_WRITEBACK_PENDING', 'error',
            `endpoint ${event.endpointId} 在 t=${tick} ${event.rawAction} 时仍有未完成缓存写回：${pending.map((item) => `${item.writebackId}(${item.pendingPages}页)`).join(', ')}`,
            { at: tick, endpointId: event.endpointId, hotplugId: event.id, pendingWritebacks: pending });
        }
        if (activeMappings.length > 0) {
          hotplugEvents[hotplugEvents.length - 1].activeMappings = activeMappings;
          addFinding(findings, 'MAPPING_ACTIVE_AT_REMOVE', 'warning',
            `endpoint ${event.endpointId} 热拔时仍有活跃映射：${activeMappings.join(', ')}`,
            { at: tick, endpointId: event.endpointId, hotplugId: event.id, mappingIds: activeMappings });
        }
      }
    }

    // 阶段 50：映射创建 / 晚更新。
    for (const mapping of scenario.mappings) {
      if (mapping.createdAt === tick) {
        applied.push({ kind: 'mapping-created', id: mapping.id, owner: mapping.owner, at: tick });
      }
      if (mapping.updatedAt === tick) {
        applied.push({ kind: 'mapping-updated', id: mapping.id, action: mapping.action, at: tick });
      }
    }

    // 快照：每个 decoder 的隔离段、占用段与可分配页。
    const decoderSnapshots = {};
    for (const decoder of scenario.decoders) {
      const endpoint = endpointState.get(decoder.endpointId);
      const isolationItems = [];

      if (endpoint.state === 'removed') {
        isolationItems.push({ start: decoder.pfnStart, end: decoder.pfnEnd, reason: 'device-offline', ref: decoder.id });
      } else if (endpoint.state === 'removing') {
        isolationItems.push({ start: decoder.pfnStart, end: decoder.pfnEnd, reason: 'device-removing', ref: decoder.id });
      } else if (endpoint.state === 'recovering') {
        isolationItems.push({ start: decoder.pfnStart, end: decoder.pfnEnd, reason: 'device-recovering', ref: decoder.id });
      }

      for (const poison of scenario.poison.filter((record) => record.decoderId === decoder.id)) {
        const extent = poisonExtent(poison, tick, decoder);
        if (!extent) continue;
        if (extent.pfnStart < extent.baseEnd) {
          isolationItems.push({
            start: extent.pfnStart, end: Math.min(extent.baseEnd, extent.pfnEnd),
            reason: 'poison', ref: poison.id,
          });
        }
        if (extent.pfnEnd > extent.baseEnd) {
          isolationItems.push({
            start: extent.baseEnd, end: extent.pfnEnd,
            reason: 'poison-spread', ref: poison.id,
          });
        }
      }

      const writebackStates = [];
      for (const writeback of scenario.writebacks.filter((record) => record.decoderId === decoder.id)) {
        const status = writebackStatus(writeback, tick);
        writebackStates.push({
          id: status.id,
          started: status.started,
          totalPages: status.totalPages,
          flushedPages: status.flushedPages,
          pendingPages: status.pendingPages,
          complete: status.complete,
        });
        if (status.started && !status.complete) {
          for (const pfn of status.pendingPfns) {
            isolationItems.push({ start: pfn, end: pfn + 1, reason: 'writeback-pending', ref: writeback.id });
          }
        }
      }

      const isolationPfnSegments = segmentReasoned(isolationItems);
      const isolationRanges = pfnSegmentsToByteSegments(isolationPfnSegments, pageSize);
      const isolatedPageCount = isolationRanges.reduce((sum, segment) => sum + segment.pages, 0);

      const occupancyItems = [];
      for (const allocation of scenario.allocations) {
        if (allocation.decoderId !== decoder.id) continue;
        if (allocation.at <= tick && (allocation.releasedAt === null || tick < allocation.releasedAt)) {
          occupancyItems.push({ start: allocation.range.pfnStart, end: allocation.range.pfnEnd, reason: 'allocation', ref: allocation.id });
        }
      }
      for (const mapping of scenario.mappings) {
        if (mapping.decoderId !== decoder.id) continue;
        const active = mapping.createdAt <= tick && (mapping.updatedAt === null || tick < mapping.updatedAt);
        if (active) {
          occupancyItems.push({ start: mapping.range.pfnStart, end: mapping.range.pfnEnd, reason: 'active-mapping', ref: mapping.id });
        }
      }
      for (const migration of scenario.migrations) {
        if (migration.decoderId !== decoder.id) continue;
        if (migrationStatusAt(migration, tick) === 'active') {
          occupancyItems.push({ start: migration.source.pfnStart, end: migration.source.pfnEnd, reason: 'migration-in-flight', ref: migration.id });
          occupancyItems.push({ start: migration.destination.pfnStart, end: migration.destination.pfnEnd, reason: 'migration-in-flight', ref: migration.id });
        }
      }
      const occupancyPfnSegments = segmentReasoned(occupancyItems);
      const occupiedRanges = pfnSegmentsToByteSegments(occupancyPfnSegments, pageSize);
      const occupiedPageCount = occupiedRanges.reduce((sum, segment) => sum + segment.pages, 0);

      const blockedCuts = [
        ...isolationPfnSegments.map((segment) => ({ start: segment.start, end: segment.end })),
        ...occupancyPfnSegments.map((segment) => ({ start: segment.start, end: segment.end })),
      ];
      const freePfnPieces = subtractIntervals(
        { start: decoder.pfnStart, end: decoder.pfnEnd },
        mergeIntervals(blockedCuts),
      );
      const allocatableRanges = freePfnPieces.map((piece) => ({
        start: piece.start * pageSize,
        end: piece.end * pageSize,
        pages: piece.end - piece.start,
      }));
      const allocatablePageCount = allocatableRanges.reduce((sum, range) => sum + range.pages, 0);
      const allocatablePfns = allocatablePageCount <= enumerateLimit
        ? freePfnPieces.flatMap((piece) => Array.from({ length: piece.end - piece.start }, (_, index) => piece.start + index))
        : undefined;

      decoderSnapshots[decoder.id] = {
        decoderId: decoder.id,
        endpointId: decoder.endpointId,
        endpointState: endpoint.state,
        recovered: endpoint.recovered,
        recoveredAt: endpoint.recoveredAt,
        base: decoder.base,
        size: decoder.size,
        pageSize,
        pageCount: decoder.pageCount,
        isolationRanges,
        isolatedPageCount,
        occupiedRanges,
        occupiedPageCount,
        allocatablePageCount,
        allocatableRanges,
        allocatablePfns,
        writebacks: writebackStates,
      };
    }

    // 阶段 60：校验本 tick 的实际分配。
    for (const allocation of scenario.allocations.filter((item) => item.at === tick)) {
      const snapshot = decoderSnapshots[allocation.decoderId];
      const violations = [];

      for (const segment of snapshot.isolationRanges) {
        const hit = intersectRanges(allocation.range, segment);
        if (hit) {
          violations.push({
            kind: 'isolation',
            reasons: segment.reasons,
            refs: segment.refs,
            range: { start: hit.start, end: hit.end, pages: (hit.end - hit.start) / pageSize },
          });
        }
      }
      for (const mapping of scenario.mappings) {
        if (mapping.decoderId !== allocation.decoderId) continue;
        const active = mapping.createdAt <= tick && (mapping.updatedAt === null || tick < mapping.updatedAt);
        if (!active) continue;
        const hit = intersectRanges(allocation.range, mapping.range);
        if (hit) {
          violations.push({
            kind: 'active-mapping',
            mappingId: mapping.id,
            owner: mapping.owner,
            reasons: ['active-mapping'],
            range: { start: hit.start, end: hit.end, pages: (hit.end - hit.start) / pageSize },
          });
        }
      }
      for (const previous of seenAllocations) {
        if (previous.decoderId !== allocation.decoderId) continue;
        const stillActive = previous.at <= tick && (previous.releasedAt === null || tick < previous.releasedAt);
        if (!stillActive) continue;
        const hit = intersectRanges(allocation.range, previous.range);
        if (hit) {
          violations.push({
            kind: 'double-allocation',
            allocationId: previous.id,
            owner: previous.owner,
            reasons: ['double-allocation'],
            range: { start: hit.start, end: hit.end, pages: (hit.end - hit.start) / pageSize },
          });
        }
      }

      const uniqueReasons = [...new Set(violations.flatMap((violation) => violation.reasons))];
      if (violations.length > 0) {
        erroneousAllocations.push({
          allocationId: allocation.id,
          owner: allocation.owner,
          at: tick,
          decoderId: allocation.decoderId,
          range: byteRange(allocation.range),
          reasons: uniqueReasons,
          violations,
          note: allocation.note ?? null,
        });
        addFinding(findings, 'ERRONEOUS_ALLOCATION', 'error',
          `错误分配 ${allocation.id}（owner=${allocation.owner}）t=${tick} decoder=${allocation.decoderId}：${uniqueReasons.join(' + ')}`,
          { at: tick, allocationId: allocation.id, decoderId: allocation.decoderId, reasons: uniqueReasons });
      }
      applied.push({
        kind: 'allocation',
        id: allocation.id,
        owner: allocation.owner,
        result: violations.length > 0 ? 'erroneous' : 'ok',
        reasons: uniqueReasons,
        at: tick,
      });
      seenAllocations.push(allocation);
    }

    timeline.push({
      t: tick,
      endpoints: scenario.endpoints.map((endpoint) => {
        const state = endpointState.get(endpoint.id);
        finalEndpointState.set(endpoint.id, state.state);
        return { id: endpoint.id, name: endpoint.name, model: endpoint.model, state: state.state, recovered: state.recovered, recoveredAt: state.recoveredAt };
      }),
      decoders: decoderSnapshots,
      applied,
    });
  }

  // 残留映射分析：扫描映射活跃窗口内与持久危险区（poison / 设备下线）的交集。
  const residualMappings = [];
  for (const mapping of scenario.mappings) {
    const hits = [];
    let crossesHotplugRemove = false;
    const lastActiveTick = mapping.updatedAt === null ? horizon : Math.min(horizon, mapping.updatedAt - 1);
    for (let tick = mapping.createdAt; tick <= lastActiveTick; tick += 1) {
      const slice = timeline[tick];
      if (!slice) continue;
      const snapshot = slice.decoders[mapping.decoderId];
      if (snapshot.endpointState === 'removed') crossesHotplugRemove = true;
      for (const segment of snapshot.isolationRanges) {
        const hazardReasons = segment.reasons.filter((reason) => MAPPING_HAZARD_REASONS.has(reason));
        if (hazardReasons.length === 0) continue;
        const hit = intersectRanges(mapping.range, segment);
        if (hit) {
          hits.push({
            t: tick,
            reasons: hazardReasons,
            refs: segment.refs,
            range: { start: hit.start, end: hit.end, pages: (hit.end - hit.start) / pageSize },
          });
        }
      }
    }
    if (hits.length === 0 && !crossesHotplugRemove) continue;

    const linkedMigration = mapping.migrationId ? migrationById.get(mapping.migrationId) : null;
    const dueAt = mapping.dueAt ?? (linkedMigration ? linkedMigration.interruptedAt ?? linkedMigration.completedAt : null);
    const delayTicks = mapping.updatedAt !== null && dueAt !== null ? mapping.updatedAt - dueAt : null;
    const mergedHazardRanges = mergeIntervals(hits.map((hit) => hit.range)).map((range) => ({
      start: range.start, end: range.end, pages: (range.end - range.start) / pageSize,
    }));
    const late = delayTicks !== null && delayTicks > 0;
    const record = {
      mappingId: mapping.id,
      owner: mapping.owner,
      decoderId: mapping.decoderId,
      range: byteRange(mapping.range),
      action: mapping.action,
      createdAt: mapping.createdAt,
      updatedAt: mapping.updatedAt,
      dueAt,
      delayTicks,
      late,
      firstDetectedAt: hits.length > 0 ? hits[0].t : null,
      lastDetectedAt: hits.length > 0 ? hits[hits.length - 1].t : null,
      crossesHotplugRemove,
      reasons: [...new Set(hits.flatMap((hit) => hit.reasons))].sort(),
      hazardRanges: mergedHazardRanges,
      hitTicks: [...new Set(hits.map((hit) => hit.t))].sort((a, b) => a - b),
      resolvedAt: mapping.updatedAt,
      status: mapping.updatedAt === null ? 'unresolved' : late ? 'updated-late' : 'updated-on-time',
      note: mapping.note,
    };
    residualMappings.push(record);
    addFinding(findings, 'RESIDUAL_MAPPING', 'error',
      `残留映射 ${mapping.id}（owner=${mapping.owner}）仍指向 poison/下线范围，首次检出 t=${record.firstDetectedAt}，状态 ${record.status}`,
      { mappingId: mapping.id, decoderId: mapping.decoderId, firstDetectedAt: record.firstDetectedAt, late });
  }

  const migrationStates = scenario.migrations.map((migration) => {
    const sourcePages = new Set();
    const destinationPages = new Set();
    const otherPages = new Set();
    for (const progress of migration.progress) {
      for (const pfn of progress.pfns) {
        if (pfn >= migration.source.pfnStart && pfn < migration.source.pfnEnd) sourcePages.add(pfn);
        else if (pfn >= migration.destination.pfnStart && pfn < migration.destination.pfnEnd) destinationPages.add(pfn);
        else otherPages.add(pfn);
      }
    }
    const terminalAt = migration.completedAt ?? migration.interruptedAt;
    return {
      migrationId: migration.id,
      decoderId: migration.decoderId,
      status: migrationStatusAt(migration, horizon),
      startedAt: migration.startedAt,
      completedAt: migration.completedAt,
      interruptedAt: migration.interruptedAt,
      terminalAt,
      resumedAt: migration.resumedAt,
      migratedSourcePages: [...sourcePages].sort((a, b) => a - b),
      migratedDestinationPages: [...destinationPages].sort((a, b) => a - b),
      unmappedProgressPages: [...otherPages].sort((a, b) => a - b),
    };
  });

  const recovery = buildRecoveryOrder(scenario, {
    residualMappings,
    migrationStates,
    hotplugEvents,
    finalEndpointState,
  });
  for (const violation of recovery.violations) {
    addFinding(findings, violation.code, 'error', violation.message, { recovery: violation });
  }

  const severityCount = findings.reduce((counts, finding) => {
    counts[finding.severity] = (counts[finding.severity] ?? 0) + 1;
    return counts;
  }, {});

  const verdict = erroneousAllocations.length === 0 && residualMappings.length === 0 && recovery.violations.length === 0
    ? 'pass'
    : 'fail';

  return {
    tool: TOOL_NAME,
    toolVersion: TOOL_VERSION,
    simulated: true,
    verdict,
    scenario: {
      name: scenario.name,
      pageSize,
      horizonTicks: horizon,
      tickCount: horizon + 1,
      endpointCount: scenario.endpoints.length,
      decoderCount: scenario.decoders.length,
      counts: {
        poison: scenario.poison.length,
        migrations: scenario.migrations.length,
        writebacks: scenario.writebacks.length,
        hotplug: scenario.hotplug.length,
        mappings: scenario.mappings.length,
        allocations: scenario.allocations.length,
      },
    },
    summary: {
      ticks: horizon + 1,
      allocationEvents: scenario.allocations.length,
      erroneousAllocations: erroneousAllocations.length,
      residualMappings: residualMappings.length,
      recoverySteps: recovery.order.length,
      recoveryViolations: recovery.violations.length,
      findingsTotal: findings.length,
      findingsBySeverity: { error: severityCount.error ?? 0, warning: severityCount.warning ?? 0, info: severityCount.info ?? 0 },
    },
    timeline,
    erroneousAllocations,
    residualMappings,
    recoveryOrder: recovery.order,
    recovery: { order: recovery.order, sequence: recovery.sequence, violations: recovery.violations },
    migrations: migrationStates,
    migrationLog,
    hotplugEvents,
    findings,
  };
}

export { buildRecoveryOrder };
