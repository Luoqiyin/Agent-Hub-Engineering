/**
 * AH-02 前端公共群数据与状态常量
 * 已对齐 AH-01 CONTRACT.md v0.2 (commit ce183f13, Blob cd621b7c) 及 e1-e3.json (3a788193)
 */

export const DATA_MODE = {
  MOCK: 'mock',
  AH01_REAL_READONLY: 'ah01_real_readonly',
  HTTP_LIVE: 'http_live',
};

export const STREAM_STATUS = {
  CONNECTED: 'connected',
  RECONNECTING: 'reconnecting',
  DISCONNECTED: 'disconnected',
  OFF: 'off',
};

export const STREAM_STATUS_LABELS = {
  connected: '中枢推送流已连通',
  reconnecting: '中枢推送流重连中（保留历史与草稿）',
  disconnected: '中枢推送流已断开',
  off: '未启用推送流',
};

export const AVAILABILITY = {
  AVAILABLE: 'available',
  UNREACHABLE: 'unreachable',
  DEGRADED: 'degraded',
  UNKNOWN: 'unknown',
};

export const AVAILABILITY_LABELS = {
  available: '在线',
  unreachable: '暂不可用',
  degraded: '部分受限',
  unknown: '待确认',
};

export const HISTORICAL_SAMPLE_AVAILABILITY_LABELS = {
  available: '当时在线（历史记录）',
  unreachable: '当时暂不可用（历史记录）',
  degraded: '当时部分受限（历史记录）',
  unknown: '当时待确认（历史记录）',
};

export const SIM_AVAILABILITY_LABELS = {
  available: '在线（演示）',
  unreachable: '暂不可用（演示）',
  degraded: '部分受限（演示）',
  unknown: '待确认（演示）',
};

export const OUTCOME_KIND = {
  PENDING: 'pending',
  REPLIED: 'replied',
  LEGITIMATE_SILENCE: 'legitimate_silence',
  UNKNOWN_OUTCOME: 'unknown_outcome',
  UNREACHABLE: 'unreachable',
  BLOCKED_BY_POLICY: 'blocked_by_policy',
  EFFECT_COMMITTED: 'effect_committed',
  EFFECT_BLOCKED: 'effect_blocked',
};

export const OUTCOME_LABELS = {
  pending: '等待回复',
  replied: '已回复',
  legitimate_silence: '保持安静',
  unknown_outcome: '结果未确认',
  unreachable: '未送达',
  blocked_by_policy: '已拦截',
  effect_committed: '已执行',
  effect_blocked: '已拦截',
};

export const AH01_RECEIPT_LABELS = {
  hub_registered: '已记录到公共群',
  attempt_reserved: '已安排发给成员',
  native_received: '成员已收到',
  native_output: '成员已回复',
  native_accepted: '成员已接手',
  responsibility_effective: '责任已生效',
  observation_disconnected: '连接断开，结果暂未确认',
  scope_changed: '范围已变更',
  effect_committed: '已完成受控写入',
  artifact_returned: '结果已交回',
  technical_check: '已完成检查',
  effect_blocked: '已被规则拦截',
};

export const HOST_STATUS_LABELS = {
  sending: '发送中',
  accepted: '已记录',
  rejected: '未发送',
};

export const READINESS = {
  READY_MULTI: 'ready_multi',
  DEGRADED_SINGLE: 'degraded_single',
  DEGRADED_ZERO: 'degraded_zero',
  UNAVAILABLE_SERVICE: 'unavailable_service',
};

export function computeReadiness(members, dataMode = DATA_MODE.MOCK, snapshotMeta = {}) {
  if (dataMode === DATA_MODE.HTTP_LIVE && snapshotMeta.service_unavailable) {
    return {
      availableCount: 0,
      totalNative: 0,
      level: READINESS.UNAVAILABLE_SERVICE,
      pillText: '服务暂未连接',
    };
  }

  const nativeMembers = (members || []).filter((m) => m.kind === 'native_agent');
  const availableCount =
    typeof snapshotMeta.available_native_count === 'number' && dataMode === DATA_MODE.HTTP_LIVE
      ? snapshotMeta.available_native_count
      : nativeMembers.filter((m) => m.availability === AVAILABILITY.AVAILABLE).length;

  const isMock = dataMode === DATA_MODE.MOCK;
  const isSyntheticServer = dataMode === DATA_MODE.HTTP_LIVE && snapshotMeta.server_mode === 'synthetic';

  if (availableCount >= 2) {
    return {
      availableCount,
      totalNative: nativeMembers.length,
      level: READINESS.READY_MULTI,
      pillText: isMock
        ? `${availableCount}/${nativeMembers.length} 成员在线（演示）`
        : isSyntheticServer
          ? `${availableCount}/${nativeMembers.length} 成员在线（联调）`
          : `${availableCount}/${nativeMembers.length} 成员在线`,
    };
  }
  if (availableCount === 1) {
    return {
      availableCount,
      totalNative: nativeMembers.length,
      level: READINESS.DEGRADED_SINGLE,
      pillText: isMock
        ? `1/${nativeMembers.length} 成员在线（演示）`
        : dataMode === DATA_MODE.AH01_REAL_READONLY
          ? `历史样本 1/${nativeMembers.length}（只读）`
          : isSyntheticServer
            ? `1/${nativeMembers.length} 成员在线（联调）`
            : `1/${nativeMembers.length} 成员在线`,
    };
  }
  if (nativeMembers.length === 0) {
    return {
      availableCount: 0,
      totalNative: 0,
      level: READINESS.DEGRADED_ZERO,
      pillText: isMock ? '尚未接入成员（演示）' : '尚未接入成员',
    };
  }
  return {
    availableCount: 0,
    totalNative: nativeMembers.length,
    level: READINESS.DEGRADED_ZERO,
    pillText: isMock
      ? `0/${nativeMembers.length} 成员暂不可用（演示）`
      : `0/${nativeMembers.length} 成员暂不可用`,
  };
}

export function formatTime(isoOrText) {
  if (!isoOrText) return '';
  if (/^\d{2}:\d{2}/.test(isoOrText)) return isoOrText;
  const d = new Date(isoOrText);
  if (Number.isNaN(d.getTime())) return String(isoOrText);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}
