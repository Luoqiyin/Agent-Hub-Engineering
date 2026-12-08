/**
 * 顶部内联提示横幅的分级与合并策略
 *
 * 目标：断连、成员降级、演示提示、范围简报（N20 3B）同时存在时，
 * 不允许叠加多张大卡片压扁聊天区（尤其在 375px 窄屏下）。
 *
 * 规则：
 * 1. 最多只展示 1 条主提示（按严重度分级：连接故障 > 历史只读/成员降级 > 本地演示）；
 * 2. 连接故障同时伴随成员降级时，把成员状态并入同一条主提示的副标签，不再多叠一张卡片；
 * 3. 范围简报（3B）在存在高优先级主提示时，自动收拢为单行轻条（可按需展开或一键跳过），
 *    在正常在线态下以紧凑卡片呈现（并抑制低优先级的本地演示条，仍保持单条视觉高度）。
 */

import { AVAILABILITY, DATA_MODE, READINESS } from './types.js';

/**
 * @param {object} params
 * @param {string} params.mode
 * @param {object} params.snapshot
 * @param {{ availableCount: number, totalNative: number, level: string }} params.readiness
 * @param {boolean} params.isOffline
 * @param {boolean} params.showBriefing
 * @param {boolean} params.briefingDismissed
 * @param {boolean} [params.briefingExpanded=false]
 * @returns {{ primary: object | null, briefing: { mode: 'full' | 'compact', expanded: boolean } | null }}
 */
export function planInlineNotices({
  mode,
  snapshot = {},
  readiness,
  isOffline = false,
  showBriefing = false,
  briefingDismissed = false,
  briefingExpanded = false,
}) {
  const isMock = mode === DATA_MODE.MOCK;
  const isAh01 = mode === DATA_MODE.AH01_REAL_READONLY;
  const isLive = mode === DATA_MODE.HTTP_LIVE;
  const members = snapshot.members || [];
  const nativeAgents = members.filter((m) => m.kind === 'native_agent');
  const totalNative = typeof readiness?.totalNative === 'number' ? readiness.totalNative : nativeAgents.length;
  const availableCount = typeof readiness?.availableCount === 'number' ? readiness.availableCount : 0;
  const level = readiness?.level || READINESS.DEGRADED_ZERO;
  const hasBriefing = Boolean(showBriefing && !briefingDismissed);

  let primary = null;
  let highPriority = false;

  // Priority 1: 服务未连接 / 连接断开（若同时存在成员降级，合并进同一条的副标签）
  if (isLive && snapshot.service_unavailable) {
    highPriority = true;
    primary = {
      kind: 'service_unavailable',
      tone: 'zero',
      compact: false,
      title: '本机公共群服务暂未连接，正在自动重试',
      desc: '现在点「排队发送」会先进入下方待发队列，连上后按序发出；未点发送的仍是本机草稿。',
      secondaryTag: '',
      action: { type: 'retry-live', label: '立即重试' },
    };
  } else if ((isLive || isMock) && isOffline) {
    highPriority = true;
    let secondaryTag = '';
    if (level === READINESS.DEGRADED_ZERO) {
      secondaryTag = totalNative === 0 ? '当前 0 名成员已接入' : '当前 0 名成员可用';
    } else if (level === READINESS.DEGRADED_SINGLE) {
      secondaryTag = `仅 1/${totalNative} 成员在线`;
    }
    primary = {
      kind: 'offline',
      tone: 'warn',
      compact: false,
      title: `连接已断开，正在自动重连…${isMock ? '（演示）' : ''}`,
      desc: '已收消息不受影响，新发消息会先在下方排队。',
      secondaryTag,
      action: null,
    };
  } else if (isAh01) {
    // Priority 2a: 历史样本只读
    highPriority = true;
    primary = {
      kind: 'ah01_readonly',
      tone: 'warn',
      compact: true,
      title: '当前为历史记录只读视图',
      desc: '仅用于查阅过往记录，不代表成员当前在线，也不会发出新消息。',
      secondaryTag: '',
      action: null,
    };
  } else if (level === READINESS.DEGRADED_SINGLE) {
    // Priority 2b: 单成员降级
    highPriority = true;
    const online = nativeAgents.find((m) => m.availability === AVAILABILITY.AVAILABLE);
    const offlineNames = nativeAgents
      .filter((m) => m.availability !== AVAILABILITY.AVAILABLE)
      .map((m) => m.display_name)
      .join('、');
    primary = {
      kind: 'degraded_single',
      tone: 'warn',
      compact: false,
      title: `当前仅 1 名成员在线（${online?.display_name || ''}在线，${offlineNames}暂不可用）`,
      desc: `你仍可与 ${online?.display_name || '在线成员'} 正常聊天、引用原文和保存本机草稿。`,
      secondaryTag: '',
      action: null,
    };
  } else if (level === READINESS.DEGRADED_ZERO) {
    // Priority 2c: 0 名成员可用 / 开源首装 0 名成员已接入
    // 注意：保留「当前 0 名」字样以兼容既有自动化核对
    highPriority = true;
    if (totalNative === 0) {
      const hasMessages = (snapshot.messages || []).length > 0;
      primary = {
        kind: 'fresh_zero',
        tone: 'zero',
        compact: true,
        title: '当前 0 名成员已接入',
        desc: hasMessages ? '接入至少 1 位本机 AI 成员后即可继续发送。' : '按下方步骤接入后即可开聊。',
        secondaryTag: '',
        action: hasMessages ? { type: 'open-members', label: '查看成员状态' } : null,
      };
    } else {
      primary = {
        kind: 'degraded_zero',
        tone: 'zero',
        compact: false,
        title: '当前 0 名成员可用',
        desc: '现在没有可用的成员，消息暂时发不出去，草稿会保留在本机；你仍可查阅历史与引用原文。',
        secondaryTag: '',
        action: null,
      };
    }
  } else if (isMock && !hasBriefing) {
    // Priority 3: 本地演示提示（极轻单行条；当范围简报打开时让位给简报，不叠两张卡片）
    primary = {
      kind: 'mock_demo',
      tone: 'demo',
      compact: true,
      title: '本地演示模式',
      desc: '当前为模拟数据，不连接真实成员；可在抽屉底部「工程详情」切换。',
      secondaryTag: '',
      action: null,
    };
  }

  let briefing = null;
  if (hasBriefing) {
    briefing = {
      mode: highPriority ? 'compact' : 'full',
      expanded: highPriority ? Boolean(briefingExpanded) : true,
    };
  }

  return { primary, briefing };
}
