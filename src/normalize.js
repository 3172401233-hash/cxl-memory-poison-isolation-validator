import { CxlScenarioError, normalizePageRange, parseAddress } from './ranges.js';

const HOTPLUG_ACTIONS = {
  remove: 'remove',
  eject: 'remove',
  unplug: 'remove',
  offline: 'remove',
  'remove-request': 'remove-request',
  'request-remove': 'remove-request',
  quiesce: 'remove-request',
  add: 'add',
  insert: 'add',
  plug: 'add',
  online: 'add',
  'recover-start': 'recover-start',
  'recovery-start': 'recover-start',
  recovery: 'recover-start',
  'recover-complete': 'recover-complete',
  'recovery-complete': 'recover-complete',
  recovered: 'recover-complete',
};

function asArray(value, field) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new CxlScenarioError(`字段 ${field} 必须是数组`);
  return value;
}

function requiredTick(value, field, fallback = 0) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new CxlScenarioError(`字段 ${field} 必须是非负整数时间片(tick)，收到 ${String(value)}`);
  }
  return value;
}

function optionalTick(value, field) {
  if (value === undefined || value === null) return null;
  return requiredTick(value, field);
}

function nonNegativeInt(value, field, fallback = 0) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new CxlScenarioError(`字段 ${field} 必须是非负整数，收到 ${String(value)}`);
  }
  return value;
}

function requireDecoder(decoderId, decoders, field) {
  const decoder = decoders.find((item) => item.id === String(decoderId));
  if (!decoder) throw new CxlScenarioError(`字段 ${field} 引用了未知 decoder: ${String(decoderId)}`);
  return decoder;
}

function assertRangeInside(range, decoder, field) {
  if (range.pfnStart < decoder.pfnStart || range.pfnEnd > decoder.pfnEnd) {
    throw new CxlScenarioError(
      `${field} 范围 ${range.start}..${range.end} 超出 decoder ${decoder.id} ` +
        `[${decoder.base}, ${decoder.base + decoder.size})`,
    );
  }
}

function normalizeProgressPages(entry, pageSize, field) {
  const pfns = [];
  for (const page of asArray(entry.pages, `${field}.pages`)) {
    const address = parseAddress(page, `${field}.pages[]`);
    if (address % pageSize !== 0) {
      throw new CxlScenarioError(`${field}.pages 中的页地址必须按 pageSize=${pageSize} 对齐: ${address}`);
    }
    pfns.push(address / pageSize);
  }
  if (entry.flushedPages !== undefined && entry.flushedPages !== null) {
    nonNegativeInt(entry.flushedPages, `${field}.flushedPages`);
  }
  return {
    at: requiredTick(entry.at, `${field}.at`),
    pfns: [...new Set(pfns)].sort((a, b) => a - b),
    flushedPages: entry.flushedPages ?? null,
  };
}

export function normalizeScenario(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new CxlScenarioError('场景输入必须是 JSON 对象');
  }

  const pageSize = Number.isInteger(input.pageSize) && input.pageSize > 0 ? input.pageSize : 4096;
  const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : 'unnamed-cxl-scenario';
  const options = {
    enumerateLimit: nonNegativeInt(input.options?.enumerateLimit, 'options.enumerateLimit', 4096),
    ...(input.options && typeof input.options === 'object' ? input.options : {}),
  };

  const endpoints = asArray(input.endpoints, 'endpoints').map((endpoint, index) => {
    if (!endpoint || typeof endpoint !== 'object' || !endpoint.id) {
      throw new CxlScenarioError(`endpoints[${index}] 缺少 id`);
    }
    const state = endpoint.state ?? 'online';
    if (!['online', 'offline', 'removing', 'removed', 'recovering'].includes(state)) {
      throw new CxlScenarioError(`endpoints[${index}].state 非法: ${state}`);
    }
    return {
      id: String(endpoint.id),
      name: typeof endpoint.name === 'string' ? endpoint.name : String(endpoint.id),
      model: typeof endpoint.model === 'string' ? endpoint.model : 'SIM-CXL-DEVICE',
      state: state === 'offline' ? 'removed' : state,
      simulated: true,
    };
  });
  const endpointIds = new Set(endpoints.map((endpoint) => endpoint.id));
  if (endpointIds.size !== endpoints.length) throw new CxlScenarioError('endpoints 中存在重复 id');
  if (endpoints.length === 0) throw new CxlScenarioError('场景至少需要一个 endpoint');

  const decoders = asArray(input.decoders, 'decoders').map((decoder, index) => {
    if (!decoder || typeof decoder !== 'object' || !decoder.id) {
      throw new CxlScenarioError(`decoders[${index}] 缺少 id`);
    }
    if (!decoder.endpoint || !endpointIds.has(String(decoder.endpoint))) {
      throw new CxlScenarioError(`decoders[${index}] ${decoder.id} 引用了未知 endpoint: ${String(decoder.endpoint)}`);
    }
    const base = parseAddress(decoder.base, `decoders[${index}].base`);
    const size = parseAddress(decoder.size, `decoders[${index}].size`);
    if (size <= 0) throw new CxlScenarioError(`decoders[${index}].size 必须大于 0`);
    if (base % pageSize !== 0 || size % pageSize !== 0) {
      throw new CxlScenarioError(`decoder ${decoder.id} 的 base/size 必须按 pageSize=${pageSize} 对齐`);
    }
    return {
      id: String(decoder.id),
      endpointId: String(decoder.endpoint),
      label: typeof decoder.label === 'string' ? decoder.label : String(decoder.id),
      base,
      size,
      pageSize,
      pfnStart: base / pageSize,
      pfnEnd: (base + size) / pageSize,
      pageCount: size / pageSize,
    };
  });
  const decoderIds = new Set(decoders.map((decoder) => decoder.id));
  if (decoderIds.size !== decoders.length) throw new CxlScenarioError('decoders 中存在重复 id');
  if (decoders.length === 0) throw new CxlScenarioError('场景至少需要一个 decoder');

  const poisonRecords = asArray(input.poison ?? input.poisonRecords, 'poison').map((record, index) => {
    const field = `poison[${index}]`;
    const decoder = requireDecoder(record.decoder, decoders, `${field}.decoder`);
    const range = normalizePageRange(record, pageSize, field);
    assertRangeInside(range, decoder, field);
    const spread = record.spread && typeof record.spread === 'object' ? record.spread : {};
    return {
      id: String(record.id ?? `POISON-${index + 1}`),
      decoderId: decoder.id,
      range,
      at: requiredTick(record.at, `${field}.at`, 0),
      severity: record.severity === 'soft' ? 'soft' : 'hard',
      spreadPagesPerTick: nonNegativeInt(record.spreadPagesPerTick ?? spread.pagesPerTick, `${field}.spreadPagesPerTick`),
      maxExtraPages: nonNegativeInt(record.maxExtraPages ?? spread.maxPages, `${field}.maxExtraPages`),
      clearedAt: optionalTick(record.clearedAt, `${field}.clearedAt`),
      reverifiedAt: optionalTick(record.reverifiedAt, `${field}.reverifiedAt`),
      source: typeof record.source === 'string' ? record.source : 'simulated-poison-list',
    };
  });
  const poisonIds = new Set(poisonRecords.map((record) => record.id));
  if (poisonIds.size !== poisonRecords.length) throw new CxlScenarioError('poison 记录存在重复 id');

  const migrations = asArray(input.migrations, 'migrations').map((migration, index) => {
    const field = `migrations[${index}]`;
    const decoder = requireDecoder(migration.decoder, decoders, `${field}.decoder`);
    const source = normalizePageRange(migration.source, pageSize, `${field}.source`);
    const destination = normalizePageRange(migration.destination, pageSize, `${field}.destination`);
    assertRangeInside(source, decoder, `${field}.source`);
    assertRangeInside(destination, decoder, `${field}.destination`);
    if (source.pages !== destination.pages) {
      throw new CxlScenarioError(`${field} source 与 destination 页数必须一致`);
    }
    const progress = asArray(migration.progress, `${field}.progress`).map((entry) => normalizeProgressPages(entry, pageSize, `${field}.progress`));
    return {
      id: String(migration.id ?? `MIG-${index + 1}`),
      decoderId: decoder.id,
      source,
      destination,
      mappingId: migration.mappingId ? String(migration.mappingId) : null,
      startedAt: requiredTick(migration.startedAt, `${field}.startedAt`, 0),
      completedAt: optionalTick(migration.completedAt, `${field}.completedAt`),
      interruptedAt: optionalTick(migration.interruptedAt, `${field}.interruptedAt`),
      interruptedReason: typeof migration.interruptReason === 'string' ? migration.interruptReason : null,
      resumedAt: optionalTick(migration.resumedAt, `${field}.resumedAt`),
      progress,
    };
  });

  const writebacks = asArray(input.writebacks, 'writebacks').map((writeback, index) => {
    const field = `writebacks[${index}]`;
    const decoder = requireDecoder(writeback.decoder, decoders, `${field}.decoder`);
    const range = normalizePageRange(writeback.range, pageSize, `${field}.range`);
    assertRangeInside(range, decoder, field);
    const progress = asArray(writeback.progress, `${field}.progress`).map((entry) => normalizeProgressPages(entry, pageSize, `${field}.progress`));
    return {
      id: String(writeback.id ?? `WB-${index + 1}`),
      decoderId: decoder.id,
      range,
      owner: typeof writeback.owner === 'string' ? writeback.owner : null,
      startedAt: requiredTick(writeback.startedAt, `${field}.startedAt`, 0),
      completedAt: optionalTick(writeback.completedAt, `${field}.completedAt`),
      progress,
    };
  });

  const hotplug = asArray(input.hotplug ?? input.hotplugEvents, 'hotplug').map((event, index) => {
    const field = `hotplug[${index}]`;
    if (!event || typeof event !== 'object' || !event.action) {
      throw new CxlScenarioError(`${field} 缺少 action`);
    }
    const action = HOTPLUG_ACTIONS[String(event.action)];
    if (!action) {
      throw new CxlScenarioError(`${field}.action 未知: ${String(event.action)}（支持 remove/add/recover-start/recover-complete 等）`);
    }
    const endpointId = String(event.endpoint ?? event.endpointId);
    if (!endpointIds.has(endpointId)) throw new CxlScenarioError(`${field} 引用了未知 endpoint: ${endpointId}`);
    return {
      id: event.id ? String(event.id) : `HP-${index + 1}`,
      at: requiredTick(event.at, `${field}.at`),
      endpointId,
      action,
      rawAction: String(event.action),
      reason: typeof event.reason === 'string' ? event.reason : null,
    };
  });

  const mappings = asArray(input.mappings, 'mappings').map((mapping, index) => {
    const field = `mappings[${index}]`;
    const decoder = requireDecoder(mapping.decoder, decoders, `${field}.decoder`);
    const range = normalizePageRange(mapping, pageSize, field);
    assertRangeInside(range, decoder, field);
    const action = mapping.action === 'remap' ? 'remap' : 'unmap';
    let newRange = null;
    if (action === 'remap') {
      const candidate = mapping.newRange ?? (mapping.newStart !== undefined ? { start: mapping.newStart, end: mapping.newEnd } : null);
      if (!candidate) throw new CxlScenarioError(`${field} action=remap 需要 newRange {start,end}`);
      newRange = normalizePageRange(candidate, pageSize, `${field}.newRange`);
      assertRangeInside(newRange, decoder, `${field}.newRange`);
    }
    return {
      id: String(mapping.id ?? `MAP-${index + 1}`),
      owner: typeof mapping.owner === 'string' ? mapping.owner : 'unknown',
      decoderId: decoder.id,
      range,
      newRange,
      createdAt: requiredTick(mapping.createdAt, `${field}.createdAt`, 0),
      updatedAt: optionalTick(mapping.updatedAt, `${field}.updatedAt`),
      action,
      dueAt: optionalTick(mapping.dueAt, `${field}.dueAt`),
      migrationId: mapping.migrationId ? String(mapping.migrationId) : null,
      note: typeof mapping.note === 'string' ? mapping.note : null,
    };
  });

  const allocations = asArray(input.allocations, 'allocations').map((allocation, index) => {
    const field = `allocations[${index}]`;
    const decoder = requireDecoder(allocation.decoder, decoders, `${field}.decoder`);
    const range = normalizePageRange(allocation, pageSize, field);
    assertRangeInside(range, decoder, field);
    return {
      id: String(allocation.id ?? `ALLOC-${index + 1}`),
      at: requiredTick(allocation.at, `${field}.at`),
      decoderId: decoder.id,
      range,
      owner: typeof allocation.owner === 'string' ? allocation.owner : 'unknown',
      releasedAt: optionalTick(allocation.releasedAt, `${field}.releasedAt`),
      note: typeof allocation.note === 'string' ? allocation.note : null,
    };
  });

  const eventTimes = [
    input.horizon,
    ...poisonRecords.flatMap((record) => [record.at, record.clearedAt, record.reverifiedAt]),
    ...migrations.flatMap((migration) => [
      migration.startedAt, migration.completedAt, migration.interruptedAt, migration.resumedAt,
      ...migration.progress.map((entry) => entry.at),
    ]),
    ...writebacks.flatMap((writeback) => [
      writeback.startedAt, writeback.completedAt, ...writeback.progress.map((entry) => entry.at),
    ]),
    ...hotplug.map((event) => event.at),
    ...mappings.flatMap((mapping) => [mapping.createdAt, mapping.updatedAt, mapping.dueAt]),
    ...allocations.flatMap((allocation) => [allocation.at, allocation.releasedAt]),
  ].filter((value) => value !== null && value !== undefined && Number.isInteger(value));
  const horizon = eventTimes.length > 0 ? Math.max(...eventTimes) : 0;

  return {
    schemaVersion: 1,
    name,
    pageSize,
    horizon,
    options,
    endpoints,
    decoders,
    poison: poisonRecords,
    migrations,
    writebacks,
    hotplug: [...hotplug].sort((a, b) => a.at - b.at),
    mappings,
    allocations,
  };
}

export { HOTPLUG_ACTIONS };
