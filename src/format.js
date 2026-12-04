import { formatAddress } from './ranges.js';

function rangeLabel(range, pageSize) {
  return `${formatAddress(range.start)}-${formatAddress(range.end)}（${range.pages ?? (range.end - range.start) / pageSize}页）`;
}

function reasonLabel(reasons) {
  return reasons.join('+') || 'unknown';
}

export function formatText(report) {
  const lines = [];
  const { scenario, summary } = report;

  lines.push('================================================================');
  lines.push(' CXL 内存状态验证报告（全部设备均为软件模拟，不访问真实硬件）');
  lines.push('================================================================');
  lines.push(`场景: ${scenario.name}`);
  lines.push(`页大小: ${scenario.pageSize} 字节 | 时间片: t=0..${scenario.horizonTicks}（共 ${scenario.tickCount} 片）`);
  lines.push(`Endpoint: ${scenario.endpointCount} | Decoder: ${scenario.decoderCount} | ` +
    `Poison ${scenario.counts.poison} / 迁移 ${scenario.counts.migrations} / 写回 ${scenario.counts.writebacks} / ` +
    `热拔插 ${scenario.counts.hotplug} / 映射 ${scenario.counts.mappings} / 分配 ${scenario.counts.allocations}`);
  lines.push(`结论: ${report.verdict === 'pass' ? 'PASS（未发现错误分配/残留映射/恢复顺序违规）' : 'FAIL（发现需要处置的问题）'}`);
  lines.push(`统计: 错误分配 ${summary.erroneousAllocations} | 残留映射 ${summary.residualMappings} | ` +
    `恢复顺序违规 ${summary.recoveryViolations} | 发现项 error=${summary.findingsBySeverity.error} ` +
    `warning=${summary.findingsBySeverity.warning} info=${summary.findingsBySeverity.info}`);
  lines.push('');

  lines.push('----------------------------------------------------------------');
  lines.push(' 每个时间片：隔离范围与可分配页');
  lines.push('----------------------------------------------------------------');
  for (const slice of report.timeline) {
    const endpointText = slice.endpoints
      .map((endpoint) => `${endpoint.id}=${endpoint.state}${endpoint.recovered ? '(recovered)' : ''}`)
      .join(', ');
    lines.push(`[t=${String(slice.t).padStart(2, ' ')}] endpoints: ${endpointText}`);
    for (const decoder of Object.values(slice.decoders)) {
      lines.push(`  decoder ${decoder.decoderId} [${formatAddress(decoder.base)}+${decoder.size}] ` +
        `state=${decoder.endpointState} 总页数=${decoder.pageCount} ` +
        `隔离=${decoder.isolatedPageCount} 占用=${decoder.occupiedPageCount} 可分配=${decoder.allocatablePageCount}`);
      for (const segment of decoder.isolationRanges) {
        lines.push(`    隔离 ${rangeLabel(segment, decoder.pageSize)} 原因=[${reasonLabel(segment.reasons)}]` +
          (segment.refs.length ? ` 来源=${segment.refs.join(',')}` : ''));
      }
      if (decoder.writebacks.some((wb) => wb.started)) {
        for (const wb of decoder.writebacks) {
          if (!wb.started) continue;
          lines.push(`    写回 ${wb.id}: 已刷 ${wb.flushedPages}/${wb.totalPages} 页，待写 ${wb.pendingPages} 页` +
            (wb.complete ? '（完成）' : '（部分写回/未完成）'));
        }
      }
      if (decoder.allocatableRanges.length > 0) {
        lines.push(`    可分配区间: ${decoder.allocatableRanges.map((range) => rangeLabel(range, decoder.pageSize)).join('；')}`);
      } else {
        lines.push('    可分配区间: 无');
      }
    }
    if (slice.applied.length > 0) {
      lines.push(`  事件: ${slice.applied.map((event) => event.kind + (event.id ? `:${event.id}` : '')).join(' | ')}`);
    }
    lines.push('');
  }

  lines.push('----------------------------------------------------------------');
  lines.push(' 错误分配（分配器把隔离/残留映射范围交给了进程）');
  lines.push('----------------------------------------------------------------');
  if (report.erroneousAllocations.length === 0) {
    lines.push('  无');
  } else {
    for (const item of report.erroneousAllocations) {
      lines.push(`! ${item.allocationId} owner=${item.owner} t=${item.at} decoder=${item.decoderId} ` +
        `range=${rangeLabel(item.range, report.scenario.pageSize)}`);
      lines.push(`  判定原因: ${item.reasons.join(' + ')}`);
      for (const violation of item.violations) {
        const where = rangeLabel(violation.range, report.scenario.pageSize);
        if (violation.kind === 'isolation') {
          lines.push(`  - 落入隔离段 [${reasonLabel(violation.reasons)}] ${where}（来源 ${violation.refs.join(',')}）`);
        } else if (violation.kind === 'active-mapping') {
          lines.push(`  - 与活跃映射 ${violation.mappingId}（owner=${violation.owner}）重叠 ${where}`);
        } else if (violation.kind === 'double-allocation') {
          lines.push(`  - 与更早分配 ${violation.allocationId}（owner=${violation.owner}）重叠 ${where}`);
        }
      }
      if (item.note) lines.push(`  备注: ${item.note}`);
    }
  }
  lines.push('');

  lines.push('----------------------------------------------------------------');
  lines.push(' 残留映射（旧页表项晚更新 / 热拔后仍指向危险范围）');
  lines.push('----------------------------------------------------------------');
  if (report.residualMappings.length === 0) {
    lines.push('  无');
  } else {
    for (const mapping of report.residualMappings) {
      lines.push(`! ${mapping.mappingId} owner=${mapping.owner} decoder=${mapping.decoderId} ` +
        `range=${rangeLabel(mapping.range, report.scenario.pageSize)}`);
      lines.push(`  生命周期: created@t=${mapping.createdAt} updated@t=${mapping.updatedAt ?? '未更新'} ` +
        `action=${mapping.action} due@t=${mapping.dueAt ?? '-'} 延迟=${mapping.delayTicks === null ? '-' : `${mapping.delayTicks} tick`} ` +
        `状态=${mapping.status}${mapping.late ? '（晚更新）' : ''}`);
      lines.push(`  首次检出 t=${mapping.firstDetectedAt ?? '-'} 末次 t=${mapping.lastDetectedAt ?? '-'} ` +
        `跨越热拔=${mapping.crossesHotplugRemove ? '是' : '否'} 危险原因=[${mapping.reasons.join(',') || '-'}]`);
      if (mapping.hazardRanges.length > 0) {
        lines.push(`  危险范围: ${mapping.hazardRanges.map((range) => rangeLabel(range, report.scenario.pageSize)).join('；')}`);
      }
      if (mapping.note) lines.push(`  备注: ${mapping.note}`);
    }
  }
  lines.push('');

  lines.push('----------------------------------------------------------------');
  lines.push(' 恢复顺序（规范化安全链与实际时间戳）');
  lines.push('----------------------------------------------------------------');
  for (const step of report.recoveryOrder) {
    const time = step.at === null ? '无时间戳' : `t=${step.at}`;
    lines.push(`  ${String(step.rank).padStart(2, '0')}. [${step.status.padEnd(11)}] ${step.title}（${time}）` +
      (step.evidence.length > 0 ? ` 证据=${step.evidence.join(',')}` : ''));
  }
  lines.push('  实际恢复事件序列:');
  if (report.recovery.sequence.length === 0) {
    lines.push('    （无恢复相关事件）');
  } else {
    for (const event of report.recovery.sequence) {
      lines.push(`    t=${String(event.t).padStart(2, ' ')}  ${event.kind}  ${event.label ?? ''}`);
    }
  }
  if (report.recovery.violations.length > 0) {
    lines.push('  顺序违规:');
    for (const violation of report.recovery.violations) {
      const ruleTag = violation.rule ? `/${violation.rule}` : '';
      lines.push(`  ! [${violation.code}${ruleTag}] ${violation.message}`);
    }
  } else {
    lines.push('  顺序违规: 无');
  }
  lines.push('');

  lines.push('----------------------------------------------------------------');
  lines.push(' 全部发现项');
  lines.push('----------------------------------------------------------------');
  for (const finding of report.findings) {
    lines.push(`  [${finding.severity.toUpperCase().padEnd(7)}] ${finding.code} ${finding.message}`);
  }
  lines.push('================================================================');
  lines.push(' 提示: 本报告由模拟场景推导，不代表真实 CXL 硬件状态；');
  lines.push('       真实环境需结合内核 CXL 驱动、Get Poison List 与设备日志核验。');
  lines.push('================================================================');
  return lines.join('\n');
}
