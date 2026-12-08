/**
 * AH-02 唯一公共群主界面控制器
 * 默认界面面向真人使用，所有工程/契约/模式切换信息收进默认折叠的「工程详情」区域。
 */

import {
  AH01_RECEIPT_LABELS,
  AVAILABILITY,
  AVAILABILITY_LABELS,
  DATA_MODE,
  HISTORICAL_SAMPLE_AVAILABILITY_LABELS,
  HOST_STATUS_LABELS,
  OUTCOME_KIND,
  OUTCOME_LABELS,
  READINESS,
  SIM_AVAILABILITY_LABELS,
  STREAM_STATUS,
  STREAM_STATUS_LABELS,
  computeReadiness,
  formatTime,
} from './types.js';
import { LocalDraftStore, generateClientRequestId } from './draft-store.js';
import { OUTBOX_STATE, Outbox, flushOutbox } from './outbox.js';
import { extractMentionedIds } from './mentions.js';
import { planInlineNotices } from './notices.js';
import {
  AUTONOMY_DEFAULTS,
  AUTONOMY_FIELD_LABELS,
  AUTONOMY_LIMITS,
  BUDGET_MODE_LABELS,
  firstAvatarChar,
  normalizeSettings,
  validateAutonomyField,
  validateMemberName,
} from './settings.js';
import { SCENARIOS } from './mock-scenarios.js';
import {
  Ah01ReadOnlyTransport,
  MockHubTransport,
  PublicGroupHttpTransport,
} from './transport.js';

const BRIEFING_STORAGE_KEY = 'agent_hub_ah02_n20_3b_briefing_dismissed_v1';

const mockTransport = new MockHubTransport();
const ah01Transport = new Ah01ReadOnlyTransport('/api/ah01/e1-e3');
const liveTransport = new PublicGroupHttpTransport('/api/v1/public-group');
const draftStore = new LocalDraftStore('public_group_main');

function browserStorage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

// 真实公共群的排队存本机，刷新不丢；演示模式只放内存，免得演示消息混进真实队列
const outboxes = {
  [DATA_MODE.HTTP_LIVE]: new Outbox(browserStorage(), 'public_group_main'),
  [DATA_MODE.MOCK]: new Outbox(null, 'mock_public_group'),
};
const RECONNECT_INTERVAL_MS = 5000;

const ui = {
  bootstrapped: false,
  mode: DATA_MODE.MOCK,
  snapshot: mockTransport.getSnapshot(),
  selectedMessageId: null,
  selectedLiveEvidence: null,
  activeTab: 'members',
  drawerOpen: typeof window !== 'undefined' ? window.innerWidth > 960 : true,
  mentionedIds: [],
  replyTo: null,
  pendingClientRequestId: null,
  isSending: false,
  draftExplicitSaved: false,
  draftUpdatedAt: null,
  showBriefingDemo: false,
  briefingDismissedOnce: false,
  briefingExpanded: false,
  // 离线排队
  flushing: false,
  flushProgress: null,
  queueStop: null,
  quietDraft: null,
  settingsDraft: {},
  settingsErrors: {},
  settingsAdvancedOpen: false,
  networkSuspectUntil: 0,
  flushNotBefore: 0,
  wasOffline: null,
  reconnecting: false,
};

const els = {
  topbar: document.getElementById('topbar'),
  sourceBanner: document.getElementById('source-banner'),
  sourcePill: document.getElementById('source-pill'),
  sourceNote: document.getElementById('source-note'),
  engLiveMeta: document.getElementById('eng-live-meta'),
  btnModeMock: document.getElementById('btn-mode-mock'),
  btnModeAh01: document.getElementById('btn-mode-ah01'),
  btnModeLive: document.getElementById('btn-mode-live'),
  scenarioSelectWrap: document.getElementById('scenario-select-wrap'),
  scenarioSelect: document.getElementById('scenario-select'),
  btnResetScenario: document.getElementById('btn-reset-scenario'),
  groupTitle: document.getElementById('group-title'),
  hostTag: document.getElementById('host-tag'),
  groupSubtitle: document.getElementById('group-subtitle'),
  readinessPill: document.getElementById('readiness-pill'),
  btnToggleDrawer: document.getElementById('btn-toggle-drawer'),
  btnCloseDrawer: document.getElementById('btn-close-drawer'),
  drawerBackdrop: document.getElementById('drawer-backdrop'),
  drawerToggleLabel: document.getElementById('drawer-toggle-label'),
  inlineNotices: document.getElementById('inline-notices'),
  messageStream: document.getElementById('message-stream'),
  jumpLatest: document.getElementById('jump-latest'),
  audienceDot: document.getElementById('audience-dot'),
  audiencePreview: document.getElementById('audience-preview'),
  mentionChips: document.getElementById('mention-chips'),
  outbox: document.getElementById('outbox'),
  quoteBar: document.getElementById('quote-bar'),
  quoteAuthor: document.getElementById('quote-author'),
  quoteExcerpt: document.getElementById('quote-excerpt'),
  btnClearQuote: document.getElementById('btn-clear-quote'),
  composerInput: document.getElementById('composer-input'),
  draftIndicator: document.getElementById('draft-indicator'),
  draftStatusText: document.getElementById('draft-status-text'),
  btnClearDraft: document.getElementById('btn-clear-draft'),
  btnSaveDraft: document.getElementById('btn-save-draft'),
  btnSend: document.getElementById('btn-send'),
  composerFootnote: document.getElementById('composer-footnote'),
  inspectorDrawer: document.getElementById('inspector-drawer'),
  tabButtons: Array.from(document.querySelectorAll('.tab-btn')),
  panelMembers: document.getElementById('panel-members'),
  panelSettings: document.getElementById('panel-settings'),
  panelEvidence: document.getElementById('panel-evidence'),
  panelScope: document.getElementById('panel-scope'),
  toastRegion: document.getElementById('toast-region'),
};

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function escapeRegExp(str) {
  return String(str ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

let toastTimer = null;
function showToast(text) {
  if (toastTimer) clearTimeout(toastTimer);
  els.toastRegion.innerHTML = '';
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = text;
  els.toastRegion.appendChild(el);
  toastTimer = setTimeout(() => {
    el.remove();
    toastTimer = null;
  }, 2800);
}

function friendlyPlatformLabel(authorOrMember) {
  if (!authorOrMember) return '成员';
  if (authorOrMember.kind === 'human') return '本机用户';
  const raw = authorOrMember.platform_label || authorOrMember.native_binding?.platform_label || '';
  if (!raw || raw === '本机人类入口') return '本机用户';
  return raw.replace(/\s*原生$/, '').trim() || raw;
}

function friendlyAudienceLabel(audience) {
  const raw = String(audience?.label || '').trim();
  if (!raw) return '唯一公共群';
  return raw
    .replaceAll('全体有权成员可见', '群内成员均可见')
    .replaceAll('全体有权成员', '群内全部成员')
    .replaceAll('历史获准记录', '历史记录')
    .replace(/当前仅\s*(\d+)\s*名原生\s*Agent\s*可达/g, '当前仅 $1 名成员在线')
    .replaceAll('仅本机有权操作者可见（受限对象）', '仅本机可见（受限消息）')
    .replaceAll('（合成 v0.2）', '（联调）');
}

function friendlyGuardSummary(g) {
  const raw = String(g?.summary || g?.reason || '').trim();
  if (!raw) return '已按当前边界拦截';
  return raw
    .replaceAll('无边界后台持续派生', '超出范围的后台连续发言')
    .replaceAll('无人值守已关闭', '安静时主动发言已关闭');
}

function friendlyAvailabilityReason(member) {
  if (!member) return '';
  if (member.kind === 'human') return '当前在本机使用公共群';
  const raw = String(member.availability_reason || '').trim();
  if (!raw) return '等待确认在线状态';
  if (raw.includes('主机重开') || raw.includes('待复查')) {
    return '服务刚重启，成员连接待确认';
  }
  if (raw.includes('服务端最新实测读数')) {
    return '待确认成员在线状态';
  }
  return raw;
}

const QUOTA_WINDOW_LABELS = { five_hour: '5 小时', weekly: '每周', monthly: '每月' };

function cleanQuotaReasonForHuman(raw) {
  let text = String(raw || '').trim();
  if (!text) return '';
  // 去掉 60 秒本地节流复用提示与内部测试编号（原文仍完整保留在「原始数据」里）
  text = text
    .replace(/[（(]60\s*秒内已查过[，,]?\s*复用上次读数[）)]/g, '')
    .replace(/[（(]60\s*秒内不重复查询[）)]/g, '')
    .replace(/[（(]h3q9\s*QT03[）)]/gi, '')
    .trim();
  if (!text) return '';
  if (text.includes('rate_limit_event')) {
    return '本轮尚未发言，暂未读到额度';
  }
  if (text.includes('额度读取接口尚未实现')) {
    return '暂不支持读取该平台额度';
  }
  return text;
}

function cleanPauseReasonForHuman(autonomyReason, cleanedQuotaReason, isUnknown) {
  const raw = String(autonomyReason || '').trim();
  if (!raw) return '';
  // 额度已用完或服务商不让用时，成员自己也回复不了：不能再说「照常回复」（N14-V03）
  const usedUp = Number(/额度已用 (\d+)%/.exec(raw)?.[1]) >= 100;
  if (usedUp || raw.startsWith('服务商当前不允许')) {
    return `已暂停主动发言（${raw}）。你发话时它可能也回复不了，要等额度恢复`;
  }
  if (isUnknown && raw.startsWith('读不到真实额度')) {
    return '未读到额度，暂停主动发言（你发话时照常回复）';
  }
  if (raw.includes('额度读取未接入')) {
    return '未接入额度读取，暂停主动发言（你发话时照常回复）';
  }
  if (cleanedQuotaReason && raw.includes(cleanedQuotaReason)) {
    return '暂停主动发言（你发话时照常回复）';
  }
  return `已暂停主动发言（${raw}；你发话时照常回复）`;
}

function currentMemberDisplay(memberId, fallbackName, fallbackAvatarChar) {
  const m = (ui.snapshot.members || []).find((x) => x.member_id === memberId);
  const name = m?.display_name || fallbackName || memberId || '成员';
  const avatarChar = m?.avatar_char || fallbackAvatarChar || firstAvatarChar(name);
  return { name, avatarChar };
}

function getCurrentSettings() {
  return normalizeSettings(ui.snapshot.settings, ui.snapshot.members || []);
}

// 成员实际所用模型的真实额度：服务端只给读到的数，读不到必须写「未知」并带原因，不推定、不省略读取时间
function friendlyQuota(member) {
  if (!member || member.kind === 'human' || !('quota' in member)) return null;
  const q = member.quota;
  const { autonomy } = getCurrentSettings();
  const hardCap = autonomy.hard_cap_percent ?? AUTONOMY_DEFAULTS.hard_cap_percent;
  const staleMinutes = autonomy.stale_minutes ?? AUTONOMY_DEFAULTS.stale_minutes;
  if (!q) {
    return {
      isUnknown: true,
      observedAt: '',
      windows: [],
      reason: '尚未读取',
      pauseText: '',
      hardCap,
    };
  }
  // 多账号（服务端自动识别）：月窗口是所有计入账号的合计，满额是 账号数 × 100%
  const accountCount = typeof q.accounts_detected === 'number' && q.accounts_detected > 1 ? q.accounts_detected : 1;
  const windows = (q.windows || [])
    .filter((w) => typeof w.used_percent === 'number')
    .map((w) => {
      const pct = Math.round(w.used_percent);
      const pooled = w.key === 'monthly' && accountCount > 1;
      const full = pooled ? 100 * accountCount : 100;
      // 自主活动预算：按窗口已过去的时间比例给（服务端算好；算不出时为 null，只按额度上限）
      const budget = typeof w.budget_percent === 'number' ? Math.round(w.budget_percent) : null;
      const ahead = budget !== null && w.used_percent > w.budget_percent;
      const level = pct >= full ? 'danger' : (!pooled && pct >= hardCap) || ahead ? 'warn' : 'ok';
      return {
        label: pooled ? `${QUOTA_WINDOW_LABELS[w.key] || w.key}合计` : QUOTA_WINDOW_LABELS[w.key] || w.key,
        percent: pct,
        budget,
        level,
        derivedStart: w.start_source === 'derived',
      };
    });
  // 读数超过过期时间按未知处理（与服务端判定同一口径）：旧数不当现在的余量显示（N14 §2、N16-V23）
  const ageMs = q.observed_at ? Date.now() - Date.parse(q.observed_at) : NaN;
  const stale = windows.length > 0 && Number.isFinite(ageMs) && ageMs > staleMinutes * 60_000;
  const isUnknown = windows.length === 0 || stale;
  const observedAt = q.observed_at ? `读于 ${formatObservedAt(q.observed_at)}` : '';
  const cleanedReason = cleanQuotaReasonForHuman(q.reason);
  const reason = stale
    ? `最近一次读数在 ${formatAge(ageMs)}前，已超过 ${staleMinutes} 分钟，按未知处理${cleanedReason ? `（${cleanedReason}）` : ''}`
    : isUnknown
      ? (cleanedReason || '暂未读到真实额度')
      : cleanedReason;
  const pauseText = q.autonomy_allowed === false && q.autonomy_reason
    ? cleanPauseReasonForHuman(q.autonomy_reason, cleanedReason, isUnknown)
    : '';
  return { isUnknown, observedAt, windows: stale ? [] : windows, reason, pauseText, hardCap };
}

function formatObservedAt(iso) {
  const at = new Date(iso);
  const time = at.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  // 不是今天读的要带上日期，免得把昨天的数看成今天的
  return at.toDateString() === new Date().toDateString()
    ? time
    : `${at.getMonth() + 1} 月 ${at.getDate()} 日 ${time}`;
}

function formatAge(ms) {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} 小时`;
  return `${Math.round(hours / 24)} 天`;
}

function renderMemberQuotaHtml(member) {
  const quota = friendlyQuota(member);
  if (!quota) return '';
  const timeHtml = quota.observedAt
    ? `<span class="member-quota__time">${escapeHtml(quota.observedAt)}</span>`
    : '';
  if (quota.isUnknown) {
    return `
      <div class="member-quota member-quota--unknown">
        <div class="member-quota__head">
          <span class="member-quota__title">额度：未知</span>
          ${timeHtml}
        </div>
        <div class="member-quota__note">原因：${escapeHtml(quota.reason)}</div>
        ${quota.pauseText ? `<div class="member-quota__pause">${escapeHtml(quota.pauseText)}</div>` : ''}
        ${renderQuotaSourceHtml(member, quota)}
      </div>
    `;
  }
  const chipsHtml = quota.windows
    .map(
      (w) =>
        `<span class="quota-chip quota-chip--${w.level}" title="${escapeHtml(w.budget === null
          ? `不知道这个窗口何时刷新，主动发言只按 ${quota.hardCap}% 上限`
          : `主动发言预算按这个窗口已过去的时间算，已用超过它就暂停主动发言。${w.derivedStart
            ? '服务商没有给窗口起点，起点按刷新时间倒推。'
            : '窗口起点来自服务商。'}`)}">${escapeHtml(w.label)} <strong>${w.percent}%</strong>${
          w.budget === null ? '' : `<span class="quota-chip__budget"> / 预算 ${w.budget}%</span>`}</span>`,
    )
    .join('');
  return `
    <div class="member-quota">
      <div class="member-quota__head">
        <span class="member-quota__title">额度已用</span>
        ${timeHtml}
      </div>
      <div class="quota-chips">${chipsHtml}</div>
      ${quota.reason ? `<div class="member-quota__note">${escapeHtml(quota.reason)}</div>` : ''}
      ${quota.pauseText ? `<div class="member-quota__pause">${escapeHtml(quota.pauseText)}</div>` : ''}
      ${renderQuotaSourceHtml(member, quota)}
    </div>
  `;
}

// 额度来源（甲 12-08 定）：账号数由服务端自动识别，不手填；起点是推算的要标出来
function renderQuotaSourceHtml(member, quota) {
  const q = member.quota || {};
  const lines = [];
  const inConfig = typeof q.accounts_in_config === 'number' ? q.accounts_in_config : 0;
  if (inConfig > 1 || (q.accounts_ended || 0) > 0) {
    const counted = typeof q.accounts_detected === 'number' ? q.accounts_detected : inConfig;
    const current = q.current_account?.id ? `，当前在用 ${q.current_account.id}` : '';
    lines.push(`识别到 ${inConfig} 个账号，${counted} 个计入月额度${current}。月额度按各账号合计，满额为 ${counted * 100}%。`);
    for (const ended of q.ended_accounts || []) {
      lines.push(`${ended.id}：${ended.status_label || '订阅已结束'}，不计入；续费后自动计入。`);
    }
  }
  const derived = (quota?.windows || []).filter((w) => w.derivedStart).map((w) => w.label);
  if (derived.length) lines.push(`${derived.join('、')}的起点为推算：服务商没有给起点，按刷新时间倒推。`);
  return lines.map((line) => `<div class="member-quota__note">${escapeHtml(line)}</div>`).join('');
}

function friendlyDeliveryReason(d) {
  const raw = String(d?.reason || '').trim();
  if (d?.outcome_kind === OUTCOME_KIND.UNKNOWN_OUTCOME) {
    if (!raw || raw.includes('具名原生终态') || raw.includes('原尝试')) {
      return '回复结果暂未确认，原始记录已保留供核对';
    }
    return raw;
  }
  if (d?.outcome_kind === OUTCOME_KIND.UNREACHABLE) {
    return raw && !raw.includes('原生会话') && !raw.includes('不可达')
      ? raw
      : '成员当前暂不可用，未由他人代发';
  }
  if (d?.outcome_kind === OUTCOME_KIND.LEGITIMATE_SILENCE) {
    return raw ? `成员说明：${raw}` : '成员已看消息，选择暂不发言';
  }
  if (d?.outcome_kind === OUTCOME_KIND.REPLIED) {
    return raw || '成员已给出回复';
  }
  if (d?.outcome_kind === OUTCOME_KIND.PENDING) {
    return raw || '已发给成员，正在等待回复';
  }
  return raw || '已记录';
}

function extractReadableEvidenceSummary(nativeEvidence) {
  if (!nativeEvidence) return [];
  if (typeof nativeEvidence === 'string') {
    return [{ key: '记录来源', value: nativeEvidence }];
  }
  if (typeof nativeEvidence !== 'object') return [];
  const items = [];
  if (nativeEvidence.source) {
    items.push({ key: '来源渠道', value: String(nativeEvidence.source) });
  }
  if (nativeEvidence.event || nativeEvidence.kind) {
    items.push({ key: '记录类型', value: String(nativeEvidence.event || nativeEvidence.kind) });
  }
  if (nativeEvidence.status || nativeEvidence.terminal !== undefined) {
    const val = nativeEvidence.status ?? (nativeEvidence.terminal ? '已完成' : '尚未结束');
    items.push({ key: '执行状态', value: String(val) });
  }
  if (nativeEvidence.observed_at || nativeEvidence.timestamp || nativeEvidence.timeUtc) {
    items.push({
      key: '记录时间',
      value: formatTime(nativeEvidence.observed_at || nativeEvidence.timestamp || nativeEvidence.timeUtc),
    });
  }
  if (nativeEvidence.native_seq !== undefined && nativeEvidence.native_seq !== null) {
    items.push({ key: '会话序号', value: String(nativeEvidence.native_seq) });
  }
  return items;
}

function getNativeAgents() {
  return (ui.snapshot.members || []).filter((m) => m.kind === 'native_agent');
}

function extractMentionedIdsFromText(text, nativeAgents) {
  return extractMentionedIds(text, nativeAgents);
}

function insertMentionIntoInput(displayName) {
  const token = `@${displayName}`;
  const current = els.composerInput.value;
  if (current.includes(token)) return;
  const start = els.composerInput.selectionStart ?? current.length;
  const end = els.composerInput.selectionEnd ?? current.length;
  const before = current.slice(0, start);
  const after = current.slice(end);
  const needLeadSpace = before.length > 0 && !/\s$/.test(before);
  const needTrailSpace = after.length === 0 || !/^\s/.test(after);
  const inserted = `${needLeadSpace ? ' ' : ''}${token}${needTrailSpace ? ' ' : ''}`;
  els.composerInput.value = `${before}${inserted}${after}`;
  const nextPos = before.length + inserted.length;
  try {
    els.composerInput.setSelectionRange(nextPos, nextPos);
  } catch {
    // ignore if unfocused in non-interactive env
  }
}

function removeMentionFromInput(displayName) {
  const current = els.composerInput.value;
  const re = new RegExp(`@${escapeRegExp(displayName)}[ \\t]?`, 'g');
  const cleaned = current.replace(re, '').replace(/^[ \t]+/, '').replace(/[ \t]{2,}/g, ' ');
  els.composerInput.value = cleaned;
}

function syncMentionsWithSnapshotText() {
  const nativeAgents = getNativeAgents();
  if (nativeAgents.length === 0) return;
  const fromText = extractMentionedIdsFromText(els.composerInput.value, nativeAgents);
  ui.mentionedIds = fromText;
}

function syncDrawerOffset() {
  if (!els.topbar) return;
  const rect = els.topbar.getBoundingClientRect();
  const topPx = Math.max(0, Math.round(rect.bottom));
  document.documentElement.style.setProperty('--drawer-top', `${topPx}px`);
  const noticesBottom = els.inlineNotices ? Math.round(els.inlineNotices.getBoundingClientRect().bottom) : topPx;
  const toastTop = Math.max(topPx, noticesBottom) + 8;
  document.documentElement.style.setProperty('--toast-top', `${toastTop}px`);
}

function setDrawerOpen(open) {
  ui.drawerOpen = Boolean(open);
  renderTopbar();
}

function hydrateLocalDraft() {
  const saved = draftStore.load();
  if (!saved) return;
  els.composerInput.value = saved.text || '';
  ui.mentionedIds = saved.mentionedIds || [];
  ui.replyTo = saved.replyTo || null;
  ui.pendingClientRequestId = saved.pendingClientRequestId || null;
  ui.draftExplicitSaved = saved.explicitSaved;
  ui.draftUpdatedAt = saved.updatedAt;
}

function persistDraft(explicitSaved = false, { resetRequestId = false } = {}) {
  if (resetRequestId) {
    ui.pendingClientRequestId = null;
  }
  const saved = draftStore.save({
    text: els.composerInput.value,
    mentionedIds: ui.mentionedIds,
    replyTo: ui.replyTo,
    pendingClientRequestId: ui.pendingClientRequestId,
    explicitSaved,
  });
  ui.draftExplicitSaved = Boolean(saved?.explicitSaved);
  ui.draftUpdatedAt = saved?.updatedAt || null;
  renderComposerState();
}

// ---------- 离线排队 ----------

function currentOutbox() {
  return outboxes[ui.mode] || null;
}

/** 连不上服务：此时点发送进入排队，不直接请求 */
function isOffline() {
  if (ui.mode === DATA_MODE.HTTP_LIVE) {
    if (ui.snapshot.service_unavailable) return true;
    if (ui.snapshot.stream_status === STREAM_STATUS.RECONNECTING ||
        ui.snapshot.stream_status === STREAM_STATUS.DISCONNECTED) return true;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
    return Date.now() < ui.networkSuspectUntil;
  }
  if (ui.mode === DATA_MODE.MOCK) {
    return ui.snapshot.stream_status === STREAM_STATUS.DISCONNECTED || Date.now() < ui.networkSuspectUntil;
  }
  return false;
}

function clearComposer() {
  els.composerInput.value = '';
  ui.mentionedIds = [];
  ui.replyTo = null;
  ui.pendingClientRequestId = null;
  ui.draftExplicitSaved = false;
  ui.draftUpdatedAt = null;
  draftStore.clear();
}

/** 把输入框里这条（用户已点发送的）放进排队，沿用它已领到的请求号 */
function enqueueComposer(clientRequestId) {
  const outbox = currentOutbox();
  const body = els.composerInput.value;
  if (!outbox || !body.trim()) return;
  outbox.add({
    id: clientRequestId || ui.pendingClientRequestId || generateClientRequestId(),
    body,
    mentionedIds: ui.mentionedIds,
    replyToId: ui.replyTo?.message_id || null,
  });
  clearComposer();
  renderAll({ scrollToBottom: false });
  showToast(
    isOffline()
      ? `已加入待发队列（共 ${outbox.size} 条）`
      : `已排在前面 ${outbox.size - 1} 条之后，按序发出`,
  );
  scheduleFlush();
}

function friendlyQueueError(result) {
  const raw = String(result?.error || result?.code || '');
  if (raw.includes('invalid_message')) return '内容或点名不符合要求，可能点名了不在群里的成员';
  if (raw.includes('request_conflict')) return '这条消息和之前的发送记录冲突，请移回输入框重新发送';
  if (result?.code === 'not_found') return '引用的消息已不可见，请移回输入框修改后再发';
  return raw || '服务未受理这条消息';
}

async function sendQueued(item) {
  const request = {
    clientRequestId: item.id,
    body: item.body,
    mentionedIds: item.mentionedIds,
    replyTo: item.replyToId ? { message_id: item.replyToId } : null,
  };
  const result = ui.mode === DATA_MODE.HTTP_LIVE
    ? await liveTransport.sendMessage(request)
    : mockTransport.sendMessage(request);
  return result.ok ? result : { ...result, error: friendlyQueueError(result) };
}

let flushTimer = null;
function scheduleFlush(delay = 0) {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushQueue();
  }, delay);
}

async function flushQueue() {
  const outbox = currentOutbox();
  if (!outbox || ui.flushing || outbox.size === 0) return;
  if (isOffline() || ui.mode === DATA_MODE.AH01_REAL_READONLY) return;
  if (Date.now() < ui.flushNotBefore) return;
  // 只剩被拒绝、等用户处理的条目时不再发；其余合格的不被它们挡住
  if (outbox.list().every((item) => item.state === OUTBOX_STATE.FAILED)) {
    renderOutbox();
    return;
  }
  const readiness = computeReadiness(ui.snapshot.members, ui.mode, ui.snapshot);
  if (readiness.availableCount === 0) {
    ui.queueStop = 'no_live_member';
    renderOutbox();
    return;
  }

  const mode = ui.mode;
  ui.flushing = true;
  ui.queueStop = null;
  ui.flushProgress = { done: 0, total: outbox.size };
  renderOutbox();
  const result = await flushOutbox(outbox, {
    acceptedIds: (ui.snapshot.messages || []).map((message) => message.client_request_id).filter(Boolean),
    send: sendQueued,
    onProgress: (_item, done, total) => {
      ui.flushProgress = { done, total };
      renderOutbox();
    },
  });
  ui.flushing = false;
  ui.flushProgress = null;
  ui.queueStop = result.stopped;
  if (mode !== ui.mode) return;

  const delivered = result.sent + result.confirmed;
  if (result.stopped === 'offline') {
    // 请求没出去：先按断线处理几秒，到时再试，避免连续重试
    ui.networkSuspectUntil = Date.now() + RECONNECT_INTERVAL_MS;
    setTimeout(() => renderAll({ scrollToBottom: false }), RECONNECT_INTERVAL_MS + 50);
  } else if (result.stopped === null && result.failed > 0) {
    showToast(delivered > 0
      ? `已发出 ${delivered} 条；${result.failed} 条没有发出，留在输入框上方等你处理`
      : `${result.failed} 条排队消息没有发出，留在输入框上方等你处理`);
  } else if (result.stopped === 'no_live_member') {
    // 服务说没有可用成员：隔一会儿再试，不连续请求
    ui.flushNotBefore = Date.now() + RECONNECT_INTERVAL_MS;
    scheduleFlush(RECONNECT_INTERVAL_MS + 50);
    showToast('现在没有可用的成员，排队消息继续保留，有成员恢复后自动发出');
  } else if (delivered > 0) {
    showToast(`排队的 ${delivered} 条消息已全部发出`);
  }
  renderAll({ scrollToBottom: delivered > 0 });
}

/** 断开与恢复的提示，并在恢复后续发排队消息 */
function trackConnection() {
  if (!ui.bootstrapped || ui.mode === DATA_MODE.AH01_REAL_READONLY) {
    ui.wasOffline = null;
    return;
  }
  const offline = isOffline();
  const queued = currentOutbox()?.size || 0;
  if (ui.wasOffline === false && offline) {
    showToast('连接已断开，新发消息会先排队');
  } else if (ui.wasOffline === true && !offline) {
    showToast(queued ? `已重新连接，正在按序发送（共 ${queued} 条）` : '已重新连接');
  }
  ui.wasOffline = offline;
  if (!offline && queued && !ui.flushing) scheduleFlush();
}

function renderOutbox() {
  const outbox = currentOutbox();
  const items = outbox ? outbox.list() : [];
  if (!items.length) {
    els.outbox.classList.add('hidden');
    els.outbox.innerHTML = '';
    return;
  }
  const offline = isOffline();
  const agents = getNativeAgents();
  const failedCount = items.filter((item) => item.state === OUTBOX_STATE.FAILED).length;
  const failed = failedCount > 0;
  const waiting = items.length - failedCount;
  let badge;
  let headDesc;
  if (ui.flushing && ui.flushProgress) {
    const currentIdx = Math.min(ui.flushProgress.done + 1, ui.flushProgress.total);
    badge = `恢复发送 · ${currentIdx}/${ui.flushProgress.total}`;
    headDesc = '已重新连接，正在按顺序发出';
  } else if (failed && waiting === 0) {
    badge = '发送受阻';
    headDesc = failedCount > 1
      ? `${failedCount} 条未发出，请逐条重试、移回修改或删除`
      : '这条未发出，请重试、移回修改或删除';
  } else if (failed) {
    // 被拒绝的条目不挡其余消息（N17-V20）
    const when = offline ? '恢复连接后' : ui.queueStop === 'no_live_member' ? '有成员恢复后' : '';
    badge = `待发队列 · ${waiting} 条`;
    headDesc = `${failedCount} 条未发出需要你处理；其余 ${waiting} 条${when}照常发出`;
  } else if (offline) {
    badge = `待发队列 · ${items.length} 条`;
    headDesc = '恢复连接后按序自动发出';
  } else if (ui.queueStop === 'no_live_member') {
    badge = `待发队列 · ${items.length} 条`;
    headDesc = '暂无可用成员，恢复后自动发出';
  } else {
    badge = `待发队列 · ${items.length} 条`;
    headDesc = '即将按顺序发出';
  }

  els.outbox.classList.remove('hidden');
  els.outbox.classList.toggle('outbox--sending', ui.flushing);
  els.outbox.classList.toggle('outbox--failed', failed);
  els.outbox.innerHTML = `
    <div class="outbox__head">
      <span class="outbox__badge"><span class="status-dot" aria-hidden="true"></span>${escapeHtml(badge)}</span>
      <span class="outbox__desc">${escapeHtml(headDesc)}</span>
    </div>
    <ol class="outbox__list">
      ${items.map((item, index) => {
        // 点名一般已写在正文里（@名字），只补正文里没有的
        const inBody = extractMentionedIds(item.body, agents);
        const mentions = item.mentionedIds
          .filter((id) => !inBody.includes(id))
          .map((id) => agents.find((agent) => agent.member_id === id)?.display_name)
          .filter(Boolean)
          .map((name) => `@${name}`)
          .join(' ');
        // 若排队项带引用，仅从当前有权快照匹配原作者，绝不泄露无权内容
        let quoteTag = '';
        if (item.replyToId) {
          const refMsg = (ui.snapshot.messages || []).find((m) => m.message_id === item.replyToId);
          const refAuthor = refMsg
            ? currentMemberDisplay(refMsg.author?.member_id, refMsg.author?.display_name).name
            : '';
          quoteTag = `<span class="outbox__quote-tag">${escapeHtml(refAuthor ? `引用 ${refAuthor}` : '含引用')}</span>`;
        }
        const state = item.state === OUTBOX_STATE.SENDING
          ? '发送中…'
          : item.state === OUTBOX_STATE.FAILED
            ? `未发出：${item.error || '服务未受理'}`
            : '';
        const actions = item.state === OUTBOX_STATE.SENDING
          ? ''
          : `<span class="outbox__actions">
              ${item.state === OUTBOX_STATE.FAILED ? `<button type="button" class="btn-text-xs" data-outbox-retry="${escapeHtml(item.id)}">重试</button>` : ''}
              <button type="button" class="btn-text-xs" data-outbox-edit="${escapeHtml(item.id)}">移回输入框</button>
              <button type="button" class="btn-text-xs" data-outbox-remove="${escapeHtml(item.id)}">删除</button>
            </span>`;
        return `
          <li class="outbox__item outbox__item--${item.state}">
            <span class="outbox__index">${index + 1}</span>
            <span class="outbox__body" title="${escapeHtml(item.body)}">${quoteTag}${mentions ? `<span class="outbox__mention">${escapeHtml(mentions)}</span> ` : ''}${escapeHtml(item.body.replace(/\s+/g, ' '))}</span>
            ${state ? `<span class="outbox__state">${escapeHtml(state)}</span>` : ''}
            ${actions}
          </li>`;
      }).join('')}
    </ol>
  `;
}

/**
 * 依据当前有权快照同步核验草稿中的引用：
 * - 若被引用原消息仍在当前有权投影内，用现行有权消息刷新 author_name / excerpt；
 * - 若已被 live 快照、snapshot.reset、remove_message_ids 或权限切换移除，
 *   立即清理 ui.replyTo（及 localStorage 里的引用标识），完整保留用户自己编写的草稿正文，
 *   且不通过报错提示泄露受限对象的存在性。
 */
function reconcileDraftQuoteWithSnapshot(snapshot) {
  if (!ui.bootstrapped || !ui.replyTo?.message_id || !snapshot) return;
  if (snapshot.data_mode === DATA_MODE.AH01_REAL_READONLY || snapshot.service_unavailable) {
    return;
  }
  const match = (snapshot.messages || []).find((m) => m.message_id === ui.replyTo.message_id);
  if (match) {
    ui.replyTo = {
      message_id: match.message_id,
      author_name: match.author?.display_name || match.author?.member_id || '成员',
      excerpt: String(match.body || '').slice(0, 60),
    };
    return;
  }
  // 原引用对象不在当前有权视图内：静默清理引用，原样保留用户草稿正文与 @点名
  ui.replyTo = null;
  ui.pendingClientRequestId = null;
  draftStore.save({
    text: els.composerInput.value,
    mentionedIds: ui.mentionedIds,
    replyTo: null,
    pendingClientRequestId: null,
    explicitSaved: ui.draftExplicitSaved,
  });
}

function initScenarioSelector() {
  els.scenarioSelect.innerHTML = '';
  for (const sc of SCENARIOS) {
    const opt = document.createElement('option');
    opt.value = sc.id;
    opt.textContent = sc.name;
    els.scenarioSelect.appendChild(opt);
  }
  els.scenarioSelect.value = mockTransport.scenarioId;
}

function renderEngineeringDetails() {
  const isMock = ui.mode === DATA_MODE.MOCK;
  const isAh01 = ui.mode === DATA_MODE.AH01_REAL_READONLY;
  const isLive = ui.mode === DATA_MODE.HTTP_LIVE;

  els.btnModeMock.classList.toggle('is-active', isMock);
  els.btnModeAh01.classList.toggle('is-active', isAh01);
  els.btnModeLive.classList.toggle('is-active', isLive);
  els.scenarioSelectWrap.classList.toggle('hidden', !isMock);
  els.btnResetScenario.classList.toggle('hidden', !isMock);

  if (isAh01) {
    els.sourcePill.textContent = 'AH-01 历史样本实证 · 只读映射';
    els.sourceNote.textContent = `e1-e3.json（commit ${(ui.snapshot.source_commit || '').slice(0, 8)}，契约 Blob ${(ui.snapshot.contract_blob || '').slice(0, 8)}）· 单原生样本只读映射`;
  } else if (isLive) {
    if (ui.snapshot.service_unavailable) {
      els.sourcePill.textContent = 'v0.2 同源接驳 · 服务未就位';
      els.sourceNote.textContent = `${ui.snapshot.service_error || '未检测到 /api/v1/public-group 同源服务'}；本机草稿照常保留。`;
    } else {
      const serverMode = ui.snapshot.server_mode || 'unknown';
      const streamText = STREAM_STATUS_LABELS[ui.snapshot.stream_status] || '未连接';
      els.sourcePill.textContent =
        serverMode === 'synthetic'
          ? 'v0.2 同源接驳 · 合成联调服务'
          : `v0.2 同源接驳 · ${serverMode}`;
      els.sourceNote.textContent = `同源 Cookie 鉴权（无前端 token）· ${streamText} · cursor=${ui.snapshot.cursor || '—'}`;
    }
  } else {
    els.sourcePill.textContent = '模拟样本 · 仅验证界面与交互';
    els.sourceNote.textContent = '当前全部成员状态、收发与回执均为本地模拟数据，不构成真实原生接入。';
  }

  if (isLive) {
    els.engLiveMeta.innerHTML = `
      <div class="eng-meta-block">
        <div class="mono">接口基址：/api/v1/public-group</div>
        <div class="mono">契约基线：CONTRACT v0.2 (ce183f13 / Blob cd621b7c)</div>
        <div class="mono">推送状态：${escapeHtml(STREAM_STATUS_LABELS[ui.snapshot.stream_status] || '未连接')} · mode=${escapeHtml(ui.snapshot.server_mode || 'unknown')}</div>
        <div class="mono">authority_version: v${escapeHtml(ui.snapshot.authority_version ?? 0)}</div>
        <div class="member-sim-controls">
          <button type="button" class="chip-btn" data-action="pull-changes">手动核对 /changes</button>
          <button type="button" class="chip-btn" data-action="retry-live">重载完整快照</button>
        </div>
      </div>
    `;
  } else if (isAh01) {
    els.engLiveMeta.innerHTML = `
      <div class="eng-meta-block">
        <div class="mono">commit: ${escapeHtml(ui.snapshot.source_commit || '—')}</div>
        <div class="mono">CONTRACT Blob: ${escapeHtml(ui.snapshot.contract_blob || '—')}</div>
      </div>
    `;
  } else {
    els.engLiveMeta.innerHTML = '';
  }
}

function renderTopbar() {
  const isAh01 = ui.mode === DATA_MODE.AH01_REAL_READONLY;
  const isLive = ui.mode === DATA_MODE.HTTP_LIVE;
  const readiness = computeReadiness(ui.snapshot.members, ui.mode, ui.snapshot);

  els.groupTitle.textContent = ui.snapshot.title || '唯一公共群';
  els.hostTag.textContent = isAh01
    ? '历史记录（只读）'
    : isLive
      ? '本机公共群'
      : '演示样本';
  els.groupSubtitle.textContent = isAh01
    ? '单成员历史记录只读查阅，不会发送新消息'
    : '聊天、陪伴与工作共用一个自然入口';

  els.readinessPill.className = 'readiness-pill';
  let pillText = readiness.pillText;
  if (!isAh01 && isOffline() && !(isLive && ui.snapshot.service_unavailable)) {
    els.readinessPill.classList.add('readiness-pill--warn');
    pillText = ui.mode === DATA_MODE.MOCK ? '连接已断开（演示）' : '连接已断开（重连中）';
  } else if (readiness.level === READINESS.READY_MULTI) {
    els.readinessPill.classList.add('readiness-pill--ok');
  } else if (readiness.level === READINESS.DEGRADED_SINGLE) {
    els.readinessPill.classList.add('readiness-pill--warn');
  } else {
    els.readinessPill.classList.add('readiness-pill--zero');
  }
  els.readinessPill.innerHTML = `<span class="status-dot" aria-hidden="true"></span><span>${escapeHtml(pillText)}</span>`;

  els.inspectorDrawer.classList.toggle('is-collapsed', !ui.drawerOpen);
  els.btnToggleDrawer.setAttribute('aria-expanded', String(ui.drawerOpen));
  els.drawerToggleLabel.textContent = ui.drawerOpen ? '收起详情' : '展开详情';

  const isNarrow = typeof window !== 'undefined' && window.innerWidth <= 960;
  els.drawerBackdrop.classList.toggle('hidden', !(ui.drawerOpen && isNarrow));
  syncDrawerOffset();
}

function renderInlineNotices() {
  const readiness = computeReadiness(ui.snapshot.members, ui.mode, ui.snapshot);
  const plan = planInlineNotices({
    mode: ui.mode,
    snapshot: ui.snapshot,
    readiness,
    isOffline: isOffline(),
    showBriefing: ui.showBriefingDemo,
    briefingDismissed: ui.briefingDismissedOnce,
    briefingExpanded: ui.briefingExpanded,
  });
  const cards = [];

  if (plan.primary) {
    const p = plan.primary;
    const secondaryHtml = p.secondaryTag
      ? `<span class="notice-secondary-tag">${escapeHtml(p.secondaryTag)}</span>`
      : '';
    const actionHtml = p.action
      ? `<div class="notice-card__actions"><button type="button" class="btn-subtle btn-notice-action" data-action="${escapeHtml(p.action.type)}">${escapeHtml(p.action.label)}</button></div>`
      : '';

    if (p.compact) {
      cards.push(`
        <div class="notice-strip notice-strip--${escapeHtml(p.tone)}" role="status">
          <div class="notice-strip__text">
            <span class="notice-card__title">${escapeHtml(p.title)}</span>
            ${secondaryHtml}
            <span class="notice-strip__desc">${escapeHtml(p.desc)}</span>
          </div>
          ${actionHtml}
        </div>
      `);
    } else {
      cards.push(`
        <div class="notice-card notice-card--${escapeHtml(p.tone)}" role="status">
          <div class="notice-card__body">
            <div class="notice-card__head">
              <span class="notice-card__title">${escapeHtml(p.title)}</span>
              ${secondaryHtml}
            </div>
            <span class="notice-card__desc">${escapeHtml(p.desc)}</span>
          </div>
          ${actionHtml}
        </div>
      `);
    }
  }

  if (plan.briefing) {
    const briefingDesc =
      '当前开放本机唯一公共群文字聊天，支持点名、引用与成员自然沉默。你可以直接继续输入或跳过，跳过不改任何权限，也不影响下方草稿。';
    if (plan.briefing.mode === 'compact') {
      cards.push(`
        <div class="notice-briefing-pill" role="region" aria-label="一次性可跳过范围简报">
          <div class="notice-briefing-pill__row">
            <span class="notice-briefing-pill__title">范围简报 · 欢迎使用唯一公共群（仅提示一次）</span>
            <div class="notice-briefing-pill__actions">
              <button type="button" class="btn-text-xs" data-action="${plan.briefing.expanded ? 'collapse-briefing' : 'expand-briefing'}">${plan.briefing.expanded ? '收起' : '查看'}</button>
              <button type="button" class="btn-text-xs" data-action="dismiss-briefing">跳过</button>
            </div>
          </div>
          ${plan.briefing.expanded ? `<p class="notice-briefing-pill__desc">${escapeHtml(briefingDesc)}</p>` : ''}
        </div>
      `);
    } else {
      cards.push(`
        <div class="notice-card notice-card--briefing" role="region" aria-label="一次性可跳过范围简报">
          <div class="notice-card__body">
            <span class="notice-card__title">欢迎使用唯一公共群（仅提示一次）</span>
            <span class="notice-card__desc">${escapeHtml(briefingDesc)}</span>
          </div>
          <div class="notice-card__actions">
            <button type="button" class="btn-subtle btn-notice-action" data-action="dismiss-briefing">跳过</button>
          </div>
        </div>
      `);
    }
  }

  els.inlineNotices.innerHTML = cards.join('');
  syncDrawerOffset();
}

// 消息流的贴底与新消息提示：在底部时新消息来了继续贴底；在看上面时位置不动，按钮上计新消息条数
const stream = { known: null, unread: 0 };
const BOTTOM_SLACK_PX = 48;

function isStreamAtBottom() {
  const el = els.messageStream;
  return el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_SLACK_PX;
}

function scrollStreamToBottom(behavior = 'instant') {
  els.messageStream.scrollTo({ top: els.messageStream.scrollHeight, behavior });
  stream.unread = 0;
  renderJumpLatest();
}

function renderJumpLatest() {
  if (!els.jumpLatest) return;
  const show = stream.unread > 0 || !isStreamAtBottom();
  els.jumpLatest.classList.toggle('hidden', !show);
  els.jumpLatest.classList.toggle('jump-latest--count', stream.unread > 0);
  els.jumpLatest.textContent = stream.unread > 0 ? (stream.unread > 99 ? '99+' : String(stream.unread)) : '↓';
  els.jumpLatest.setAttribute('aria-label', stream.unread > 0 ? `有 ${stream.unread} 条新消息，跳到最新` : '跳到最新消息');
}

function renderMessages(scrollToBottom = false) {
  const wasAtBottom = stream.known === null || isStreamAtBottom();
  const keepTop = els.messageStream.scrollTop;
  const ids = (ui.snapshot.messages || []).map((m) => m.message_id);
  const fresh = stream.known === null ? 0 : ids.filter((id) => !stream.known.has(id)).length;
  stream.known = new Set(ids);
  renderMessageStream();
  if (ids.length === 0) {
    els.messageStream.scrollTo({ top: 0, behavior: 'instant' });
    stream.unread = 0;
    renderJumpLatest();
    return;
  }
  if (scrollToBottom || wasAtBottom) {
    scrollStreamToBottom();
  } else {
    els.messageStream.scrollTo({ top: keepTop, behavior: 'instant' });
    stream.unread += fresh;
    renderJumpLatest();
  }
}

function renderEmptyStreamHtml() {
  const isLive = ui.mode === DATA_MODE.HTTP_LIVE;
  const nativeAgents = getNativeAgents();
  const readiness = computeReadiness(ui.snapshot.members, ui.mode, ui.snapshot);

  if (isLive && ui.snapshot.service_unavailable) {
    return `
      <div class="empty-state-card" role="region" aria-label="服务暂未连接引导">
        <div class="empty-state-card__eyebrow">本机公共群 · 等待连接</div>
        <h2 class="empty-state-card__title">暂未连接到本机公共群服务</h2>
        <p class="empty-state-card__desc">页面正在自动重试连接。你现在可以直接在下方写本机草稿，或点击「排队发送」，连上后会按顺序自动发出。</p>
        <div class="empty-state-card__actions">
          <button type="button" class="btn-secondary" data-action="retry-live">立即重试连接</button>
        </div>
      </div>
    `;
  }

  // 开源首装空群：尚未接入任何 AI 成员（不做人设入口）
  if (nativeAgents.length === 0) {
    return `
      <div class="empty-state-card" role="region" aria-label="首次使用公共群引导">
        <div class="empty-state-card__eyebrow">本机免费运行 · 尚未接入成员</div>
        <h2 class="empty-state-card__title">欢迎来到唯一公共群</h2>
        <p class="empty-state-card__desc">这里是你和本机 AI 成员共用的公共聊天空间，所有消息和草稿都保存在你自己的电脑上。当前还没有接入任何成员。</p>
        <ol class="empty-state-steps">
          <li><strong>准备本机 AI 工具</strong>：确认你常用的工具（如 Codex、Claude Code 或 DeepSeek Harness 等）已在本机安装并登录。</li>
          <li><strong>接入第一位成员</strong>：按本机启动说明把至少 1 位（推荐 2 位）成员接入这个公共群；每位成员保持独立身份，不互相冒充。</li>
          <li><strong>回到这里直接开聊</strong>：成员上线后顶部状态会变为「在线」，就能直接聊天、用 <code>@名字</code> 点名或引用消息。现在也可以先在下方写本机草稿，草稿绝不会自动发出。</li>
        </ol>
        <div class="empty-state-card__actions">
          <button type="button" class="btn-primary" data-action="open-members">查看成员状态与设置</button>
        </div>
      </div>
    `;
  }

  if (readiness.availableCount === 0) {
    const names = nativeAgents.map((m) => m.display_name).join('、');
    return `
      <div class="empty-state-card" role="region" aria-label="等待成员上线引导">
        <div class="empty-state-card__eyebrow">已登记 ${nativeAgents.length} 位成员 · 暂未上线</div>
        <h2 class="empty-state-card__title">公共群已就绪，正在等待成员上线</h2>
        <p class="empty-state-card__desc">当前已登记 ${escapeHtml(names)}，但暂时都处于不可用状态。在本机启动或恢复成员连接后，这里会自动变为在线。</p>
        <p class="empty-state-card__desc">等待期间你可以先在下方写本机草稿，草稿只留在你的浏览器里，绝不会自动发出。</p>
        <div class="empty-state-card__actions">
          <button type="button" class="btn-secondary" data-action="open-members">查看成员状态</button>
        </div>
      </div>
    `;
  }

  const onlineNames = nativeAgents
    .filter((m) => m.availability === AVAILABILITY.AVAILABLE)
    .map((m) => m.display_name)
    .join('、');
  return `
    <div class="empty-state-card" role="region" aria-label="空群开聊引导">
      <div class="empty-state-card__eyebrow">${readiness.availableCount} 位成员在线</div>
      <h2 class="empty-state-card__title">公共群已连通，现在就可以开聊</h2>
      <p class="empty-state-card__desc">${escapeHtml(onlineNames)} 已在线。直接在下方发一句就能开始对话，需要指定某位回应时输入 <code>@名字</code> 或点输入框上方的点名胶囊。</p>
      <div class="empty-state-card__actions">
        <button type="button" class="btn-primary" data-action="focus-composer">开始输入第一条消息</button>
        <button type="button" class="btn-secondary" data-action="open-members">查看成员状态</button>
      </div>
    </div>
  `;
}

function renderMessageStream() {
  const isAh01 = ui.mode === DATA_MODE.AH01_REAL_READONLY;
  const isLive = ui.mode === DATA_MODE.HTTP_LIVE;
  const messages = ui.snapshot.messages || [];

  if (messages.length === 0) {
    els.messageStream.innerHTML = renderEmptyStreamHtml();
    return;
  }

  const fragments = [];
  fragments.push(
    isAh01
      ? '<div class="stream-day-divider">历史样本记录（只读）</div>'
      : isLive
        ? '<div class="stream-day-divider">本机唯一公共群 · 消息记录</div>'
        : '<div class="stream-day-divider">唯一公共群 · 演示消息</div>',
  );

  for (const msg of messages) {
    const isHuman = msg.author.kind === 'human';
    const isSelected = ui.selectedMessageId === msg.message_id;
    const authorDisplay = currentMemberDisplay(
      msg.author.member_id,
      msg.author.display_name,
      msg.author.avatar_char,
    );

    const quotedRefMsg = msg.reply_to
      ? messages.find((m) => m.message_id === msg.reply_to.message_id)
      : null;
    const quotedAuthorName = quotedRefMsg
      ? currentMemberDisplay(quotedRefMsg.author.member_id, quotedRefMsg.author.display_name).name
      : msg.reply_to?.author_name || msg.reply_to?.message_id || '';

    const quoteHtml = msg.reply_to
      ? `
        <button type="button" class="msg-quote" data-jump-id="${escapeHtml(msg.reply_to.message_id)}" title="跳转到原消息">
          <span class="msg-quote__author">引用 ${escapeHtml(quotedAuthorName)}</span>
          <span class="msg-quote__text">${escapeHtml(msg.reply_to.excerpt || '')}</span>
        </button>
      `
      : '';

    const followupRefMsg = msg.natural_followup_of_message_id
      ? messages.find((m) => m.message_id === msg.natural_followup_of_message_id)
      : null;
    const followupAuthorName = followupRefMsg
      ? currentMemberDisplay(followupRefMsg.author.member_id, followupRefMsg.author.display_name).name
      : msg.natural_followup_author;

    const followupChip =
      msg.natural_followup_of_message_id && followupAuthorName
        ? `<span class="followup-chip">承接自 ${escapeHtml(followupAuthorName)}</span>`
        : msg.natural_followup_of_message_id
          ? `<span class="followup-chip">自然承接</span>`
          : '';

    const hostReceiptLabel = HOST_STATUS_LABELS[msg.receipt?.host_status] || '已记录';
    const authorPlatform = friendlyPlatformLabel(msg.author);
    const receiptSummary = isHuman
      ? `<span class="receipt-tag">${escapeHtml(hostReceiptLabel)}</span>`
      : `<span class="receipt-tag">作者：${escapeHtml(authorDisplay.name)} · ${escapeHtml(authorPlatform)}</span>`;

    const outcomePills = [];
    for (const d of msg.receipt?.deliveries || []) {
      const targetName = currentMemberDisplay(d.member_id, d.display_name).name;
      if (d.outcome_kind === OUTCOME_KIND.LEGITIMATE_SILENCE) {
        outcomePills.push(`
          <button type="button" class="outcome-pill outcome-pill--silence" data-inspect-id="${escapeHtml(msg.message_id)}">
            <span class="outcome-badge">保持安静</span>
            <span>${escapeHtml(targetName)}已看消息，选择暂不发言${d.reason ? ` · 成员说明：${escapeHtml(d.reason)}` : ''}</span>
          </button>
        `);
      } else if (d.outcome_kind === OUTCOME_KIND.UNKNOWN_OUTCOME) {
        outcomePills.push(`
          <button type="button" class="outcome-pill outcome-pill--unknown" data-inspect-id="${escapeHtml(msg.message_id)}">
            <span class="outcome-badge">结果未确认</span>
            <span>${escapeHtml(targetName)} · ${escapeHtml(friendlyDeliveryReason(d))}</span>
          </button>
        `);
      } else if (d.outcome_kind === OUTCOME_KIND.UNREACHABLE) {
        outcomePills.push(`
          <button type="button" class="outcome-pill outcome-pill--unreachable" data-inspect-id="${escapeHtml(msg.message_id)}">
            <span class="outcome-badge">未送达</span>
            <span>${escapeHtml(targetName)}当前暂不可用，未由他人代发</span>
          </button>
        `);
      } else if (d.outcome_kind === OUTCOME_KIND.PENDING) {
        outcomePills.push(`
          <button type="button" class="outcome-pill outcome-pill--pending" data-inspect-id="${escapeHtml(msg.message_id)}">
            <span class="outcome-badge">等待回复</span>
            <span>已发给 ${escapeHtml(targetName)}，正在等待回复…</span>
          </button>
        `);
      } else if (d.outcome_kind === OUTCOME_KIND.BLOCKED_BY_POLICY) {
        outcomePills.push(`
          <button type="button" class="outcome-pill outcome-pill--guard" data-inspect-id="${escapeHtml(msg.message_id)}">
            <span class="outcome-badge">已拦截</span>
            <span>${escapeHtml(targetName)} · ${escapeHtml(d.reason || '受当前范围限制')}</span>
          </button>
        `);
      } else if (d.outcome_kind === OUTCOME_KIND.EFFECT_COMMITTED) {
        outcomePills.push(`
          <button type="button" class="outcome-pill outcome-pill--silence" data-inspect-id="${escapeHtml(msg.message_id)}">
            <span class="outcome-badge">已执行</span>
            <span>${escapeHtml(d.reason || '')}</span>
          </button>
        `);
      } else if (d.outcome_kind === OUTCOME_KIND.EFFECT_BLOCKED) {
        outcomePills.push(`
          <button type="button" class="outcome-pill outcome-pill--guard" data-inspect-id="${escapeHtml(msg.message_id)}">
            <span class="outcome-badge">已拦截</span>
            <span>${escapeHtml(d.reason || '')}</span>
          </button>
        `);
      }
    }

    for (const g of msg.guard_events || []) {
      const guardSummary = friendlyGuardSummary(g);
      outcomePills.push(`
        <button type="button" class="outcome-pill outcome-pill--guard" data-inspect-id="${escapeHtml(msg.message_id)}">
          <span class="outcome-badge">边界提醒</span>
          <span>${escapeHtml(guardSummary)}</span>
        </button>
      `);
    }

    fragments.push(`
      <article class="msg-row ${isHuman ? 'msg-row--human' : 'msg-row--agent'}" data-message-id="${escapeHtml(msg.message_id)}">
        <div class="msg-card ${isHuman ? 'msg-card--human' : 'msg-card--agent'} ${isSelected ? 'msg-card--selected' : ''}">
          <div class="msg-header">
            <div class="msg-author">
              <span class="avatar-badge avatar-badge--${escapeHtml(msg.author.avatar_key || 'human')}">${escapeHtml(authorDisplay.avatarChar)}</span>
              <span class="author-name">${escapeHtml(authorDisplay.name)}</span>
              <span class="platform-chip">${escapeHtml(authorPlatform)}</span>
              ${followupChip}
            </div>
            <div class="msg-meta-right">
              <span>${escapeHtml(formatTime(msg.created_at))}</span>
              ${!isAh01 ? `<button type="button" class="msg-action-link" data-quote-id="${escapeHtml(msg.message_id)}">引用</button>` : ''}
              <button type="button" class="msg-action-link" data-inspect-id="${escapeHtml(msg.message_id)}">依据</button>
            </div>
          </div>

          ${quoteHtml}
          <p class="msg-body">${escapeHtml(msg.body)}</p>

          <div class="msg-footer">
            <span>受众：${escapeHtml(friendlyAudienceLabel(msg.audience))}</span>
            ${receiptSummary}
          </div>
        </div>
        ${outcomePills.length > 0 ? `<div class="turn-outcomes">${outcomePills.join('')}</div>` : ''}
      </article>
    `);
  }

  els.messageStream.innerHTML = fragments.join('');
}

function renderComposerState() {
  const isAh01 = ui.mode === DATA_MODE.AH01_REAL_READONLY;
  const isLive = ui.mode === DATA_MODE.HTTP_LIVE;
  const isUnauthorizedViewer = ui.mode === DATA_MODE.MOCK && ui.snapshot.viewer_id !== 'mem_jia';
  const readiness = computeReadiness(ui.snapshot.members, ui.mode, ui.snapshot);
  const nativeAgents = getNativeAgents();

  els.mentionChips.innerHTML =
    isAh01 || (isLive && ui.snapshot.service_unavailable)
      ? ''
      : nativeAgents
          .map((agent) => {
            const active = ui.mentionedIds.includes(agent.member_id);
            const offline = agent.availability !== AVAILABILITY.AVAILABLE;
            const suffix = offline ? '（暂不可用）' : '';
            return `
              <button
                type="button"
                class="mention-chip ${offline ? 'mention-chip--offline' : ''} ${active ? 'is-active' : ''}"
                data-mention-id="${escapeHtml(agent.member_id)}"
                aria-pressed="${String(active)}"
              >@${escapeHtml(agent.display_name)}${suffix}</button>
            `;
          })
          .join('');

  const mentionedAgents = ui.mentionedIds
    .map((id) => nativeAgents.find((m) => m.member_id === id))
    .filter(Boolean);

  const mentionEcho =
    mentionedAgents.length > 0
      ? ` · 已点名 ${mentionedAgents.map((a) => `@${a.display_name}${a.availability !== AVAILABILITY.AVAILABLE ? '（暂不可用）' : ''}`).join(' ')}`
      : '';

  els.audienceDot.className = 'audience-dot';
  if (isAh01) {
    els.audienceDot.classList.add('audience-dot--warn');
    els.audiencePreview.textContent = '历史记录只读视图 · 下方内容仅存为本机草稿，不会发出';
  } else if (isOffline() && !isUnauthorizedViewer) {
    els.audienceDot.classList.add('audience-dot--warn');
    els.audiencePreview.textContent = `发送至：唯一公共群（离线排队中）${mentionEcho}`;
  } else if (isUnauthorizedViewer) {
    els.audienceDot.classList.add('audience-dot--zero');
    els.audiencePreview.textContent = '当前处于无权读者视角（只读）';
  } else if (readiness.level === READINESS.DEGRADED_ZERO) {
    // 顶部横幅已说明「当前 0 名成员可用 / 已接入」，此处不再重复同一句，只表明当前动作范围
    els.audienceDot.classList.add('audience-dot--zero');
    els.audiencePreview.textContent = `仅保存为本机草稿${mentionEcho}`;
  } else if (readiness.level === READINESS.DEGRADED_SINGLE) {
    els.audienceDot.classList.add('audience-dot--warn');
    const online = nativeAgents.find((m) => m.availability === AVAILABILITY.AVAILABLE);
    els.audiencePreview.textContent = `发送至：唯一公共群（当前仅 ${online?.display_name || '1 名成员'} 在线）${mentionEcho}`;
  } else {
    const tail =
      mentionedAgents.length > 0
        ? `${mentionEcho}（群内成员均可见）`
        : `（${readiness.availableCount} 名成员在线）`;
    els.audiencePreview.textContent = `发送至：唯一公共群${tail}`;
  }

  // 引用条只投影当前有权快照中的原消息；服务不可用或已移除时不显示内存里的旧摘要
  const currentQuote = ui.snapshot.messages?.find((message) => message.message_id === ui.replyTo?.message_id);
  if (currentQuote && !isAh01) {
    els.quoteBar.classList.remove('hidden');
    els.quoteAuthor.textContent = currentMemberDisplay(
      currentQuote.author?.member_id,
      currentQuote.author?.display_name,
    ).name;
    els.quoteExcerpt.textContent = String(currentQuote.body || '').slice(0, 60);
  } else {
    els.quoteBar.classList.add('hidden');
  }

  const hasText = els.composerInput.value.trim().length > 0;
  const hasAnyDraft = hasText || Boolean(ui.replyTo) || ui.mentionedIds.length > 0;
  els.draftIndicator.classList.toggle('draft-indicator--saved', hasAnyDraft);
  els.btnClearDraft.classList.toggle('hidden', !hasAnyDraft);

  if (hasAnyDraft) {
    const timePart = ui.draftUpdatedAt ? `（${formatTime(ui.draftUpdatedAt)}）` : '';
    els.draftStatusText.textContent = ui.draftExplicitSaved
      ? `本机草稿已手动保存 · 不会自动发出${timePart}`
      : `本机草稿已自动保存 · 不会自动发出${timePart}`;
  } else {
    els.draftStatusText.textContent = '尚未输入';
  }

  // 断开时也能点发送：消息进排队，恢复后按顺序发出
  const offline = isOffline();
  const queueWaiting = (currentOutbox()?.size || 0) > 0;
  const canSend =
    !ui.isSending &&
    !isAh01 &&
    !isUnauthorizedViewer &&
    hasText &&
    (offline || queueWaiting || readiness.availableCount > 0);
  els.btnSend.disabled = !canSend;
  els.btnSend.textContent = ui.isSending ? '发送中…' : offline ? '排队发送' : '发送';

  if (isAh01) {
    els.composerInput.placeholder = '当前为历史只读视图，输入内容仅存为本机草稿…（Shift+Enter 换行）';
    els.composerFootnote.textContent = '历史只读视图不会发出消息；按 Enter 或点击「仅存本机草稿」可保存到本机，绝不会自动发出。';
  } else if (offline && !isUnauthorizedViewer) {
    els.composerInput.placeholder = '输入内容后点「排队发送」；未点发送的将保留为本机草稿…（Shift+Enter 换行）';
    els.composerFootnote.textContent = '上方「待发队列」重连后按序自动发出；输入框内未点发送的为本机草稿，不会自动发出。';
  } else if (readiness.availableCount === 0) {
    els.composerInput.placeholder =
      readiness.totalNative === 0
        ? '可以先在这里写本机草稿…（Shift+Enter 换行）'
        : '先写点什么存作本机草稿…（Shift+Enter 换行）';
    els.composerFootnote.textContent = '按 Enter 或点「仅存本机草稿」保存在本机浏览器，刷新不丢失，绝不会自动发出。';
  } else {
    els.composerInput.placeholder = '在群里聊点什么，或输入 @名字 点名…（按 Enter 发送，Shift+Enter 换行）';
    els.composerFootnote.textContent = '按 Enter 或点击「发送」提交；未点发送的内容为本机草稿，刷新不丢失，绝不自动发出。';
  }
}

function renderInspector() {
  for (const btn of els.tabButtons) {
    const active = btn.dataset.tab === ui.activeTab;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  }
  els.panelMembers.classList.toggle('hidden', ui.activeTab !== 'members');
  els.panelSettings.classList.toggle('hidden', ui.activeTab !== 'settings');
  els.panelEvidence.classList.toggle('hidden', ui.activeTab !== 'evidence');
  els.panelScope.classList.toggle('hidden', ui.activeTab !== 'scope');

  renderMembersPanel();
  renderSettingsPanel();
  renderEvidencePanel();
  renderScopePanel();
}

function renderMembersPanel() {
  const isMock = ui.mode === DATA_MODE.MOCK;
  const isAh01 = ui.mode === DATA_MODE.AH01_REAL_READONLY;
  const isLive = ui.mode === DATA_MODE.HTTP_LIVE;
  const availLabels = isMock
    ? SIM_AVAILABILITY_LABELS
    : isAh01
      ? HISTORICAL_SAMPLE_AVAILABILITY_LABELS
      : AVAILABILITY_LABELS;

  const membersHtml = (ui.snapshot.members || [])
    .map((m) => {
      const badgeClass =
        m.availability === AVAILABILITY.AVAILABLE
          ? 'state-badge--ok'
          : m.availability === AVAILABILITY.UNREACHABLE
            ? 'state-badge--off'
            : 'state-badge--warn';
      const badgeText =
        m.kind === 'human' ? '本机用户' : availLabels[m.availability] || m.availability;

      const simToggle =
        isMock && m.kind === 'native_agent'
          ? `
            <div class="member-sim-controls" aria-label="模拟切换 ${escapeHtml(m.display_name)} 状态">
              <button type="button" class="chip-btn ${m.availability === AVAILABILITY.AVAILABLE ? 'is-active' : ''}" data-sim-member="${escapeHtml(m.member_id)}" data-sim-avail="available">模拟在线</button>
              <button type="button" class="chip-btn ${m.availability === AVAILABILITY.UNREACHABLE ? 'is-active' : ''}" data-sim-member="${escapeHtml(m.member_id)}" data-sim-avail="unreachable">模拟暂不可用</button>
            </div>
          `
          : '';

      return `
        <div class="member-card">
          <div class="member-card__top">
            <div class="msg-author">
              <span class="avatar-badge avatar-badge--${escapeHtml(m.avatar_key || 'human')}">${escapeHtml(m.avatar_char)}</span>
              <strong>${escapeHtml(m.display_name)}</strong>
            </div>
            <span class="state-badge ${badgeClass}">${escapeHtml(badgeText)}</span>
          </div>
          <div class="member-card__meta">
            <span>来源：${escapeHtml(friendlyPlatformLabel(m))}</span>
            <span>状态说明：${escapeHtml(friendlyAvailabilityReason(m))}</span>
          </div>
          ${renderMemberQuotaHtml(m)}
          <details class="raw-data-details">
            <summary>原始数据</summary>
            <div class="member-card__meta" style="margin-top:6px;">
              <span class="mono">member_id: ${escapeHtml(m.member_id)}</span>
              <span class="mono">session: ${escapeHtml(m.native_binding?.native_session_id || '—')}</span>
              <span class="mono">evidence_level: ${escapeHtml(m.native_binding?.evidence_level || '—')}</span>
              ${'quota' in m ? `<pre class="raw-json">${escapeHtml(JSON.stringify(m.quota ?? null, null, 2))}</pre>` : ''}
            </div>
          </details>
          ${simToggle}
        </div>
      `;
    })
    .join('');

  const viewerSwitchHtml =
    isMock && mockTransport.scenarioId === 's5_revoked_isolation'
      ? `
        <div class="panel-section">
          <h2 class="panel-section__title">读者视角对照（演示）</h2>
          <div class="timeline-item">
            <div class="notice-card__desc" style="margin-bottom:8px;">切换无权读者视角可演示受限消息与引用的隐匿效果。</div>
            <div class="member-sim-controls">
              <button type="button" class="chip-btn ${ui.snapshot.viewer_id === 'mem_jia' ? 'is-active' : ''}" data-sim-viewer="mem_jia">有权本机用户（甲）</button>
              <button type="button" class="chip-btn ${ui.snapshot.viewer_id === 'viewer_guest' ? 'is-active' : ''}" data-sim-viewer="viewer_guest">无权读者（隐匿）</button>
            </div>
          </div>
        </div>
      `
      : '';

  const mockOffline = ui.snapshot.stream_status === STREAM_STATUS.DISCONNECTED;
  const connectionDrillHtml = isMock
    ? `
        <div class="panel-section">
          <h2 class="panel-section__title">连接演练（演示）</h2>
          <div class="timeline-item">
            <div class="notice-card__desc" style="margin-bottom:8px;">模拟断网后连发几条，看输入框上方的排队；恢复连接后会按顺序自动发出。</div>
            <div class="member-sim-controls">
              <button type="button" class="chip-btn ${mockOffline ? '' : 'is-active'}" data-sim-stream="connected">连接正常</button>
              <button type="button" class="chip-btn ${mockOffline ? 'is-active' : ''}" data-sim-stream="disconnected">模拟断网</button>
            </div>
          </div>
        </div>
      `
    : '';

  const nativeAgents = getNativeAgents();
  const noNativeMembersHint =
    !isAh01 && !(isLive && ui.snapshot.service_unavailable) && nativeAgents.length === 0
      ? `
        <div class="timeline-item">
          <strong>还没有接入任何 AI 成员</strong>
          <p class="notice-card__desc" style="margin:6px 0 0;">接入本机 AI 成员（如 Codex、Claude Code 或 DeepSeek Harness）后，它们会带着独立身份出现在这里，并实时显示在线状态与额度读数。</p>
        </div>
      `
      : '';

  els.panelMembers.innerHTML = `
    <div class="panel-section">
      <h2 class="panel-section__title">群成员状态</h2>
      ${membersHtml || '<p class="notice-card__desc">暂未获取到成员列表。</p>'}
      ${noNativeMembersHint}
    </div>
    ${viewerSwitchHtml}
    ${connectionDrillHtml}
    <div class="panel-section">
      <div class="settings-shortcut">
        <span class="notice-card__desc">主动发言、休息时段与改名已统一移到「设置」页。</span>
        <button type="button" class="chip-btn" data-action="open-settings">去设置</button>
      </div>
    </div>
  `;
}

function renderSettingsPanel() {
  const isAh01 = ui.mode === DATA_MODE.AH01_REAL_READONLY;
  const isLive = ui.mode === DATA_MODE.HTTP_LIVE;
  const disabled = isAh01 || (isLive && ui.snapshot.service_unavailable);
  const off = disabled ? 'disabled' : '';
  const settings = getCurrentSettings();
  const { autonomy, autonomy_defaults: defaults, names } = settings;
  const members = ui.snapshot.members || [];
  const humanMember = members.find((m) => m.kind === 'human');
  const nativeAgents = getNativeAgents();

  const renderNumberSetting = ({ field, desc, min, max, unit }) => {
    const label = AUTONOMY_FIELD_LABELS[field];
    const currentVal = autonomy[field];
    const defaultVal = defaults[field] ?? AUTONOMY_DEFAULTS[field];
    const draftKey = `autonomy:${field}`;
    const shownVal = Object.hasOwn(ui.settingsDraft, draftKey) ? ui.settingsDraft[draftKey] : String(currentVal);
    const errText = ui.settingsErrors[draftKey] || '';
    const isDefault = currentVal === defaultVal;
    const minHint = field === 'idle_max_minutes' ? autonomy.idle_first_minutes : min;
    return `
      <div class="setting-item">
        <div class="setting-item__head">
          <strong>${escapeHtml(label)}</strong>
          <span class="setting-meta">当前 ${currentVal}${unit} · 默认 ${defaultVal}${unit}</span>
        </div>
        <div class="notice-card__desc">${escapeHtml(desc)}（允许 ${minHint}–${max}${unit} 的整数）</div>
        <div class="setting-item__controls">
          <div class="setting-input-group">
            <input
              type="number"
              inputmode="numeric"
              step="1"
              min="${minHint}"
              max="${max}"
              class="setting-number-input ${errText ? 'is-invalid' : ''}"
              data-setting-input="${escapeHtml(draftKey)}"
              aria-label="${escapeHtml(label)}"
              value="${escapeHtml(shownVal)}"
              ${off}
            />
            <span class="setting-unit">${escapeHtml(unit.trim())}</span>
          </div>
          <div class="setting-item__btns">
            <button type="button" class="chip-btn" data-save-autonomy="${escapeHtml(field)}" ${off}>保存</button>
            <button type="button" class="chip-btn" data-reset-autonomy="${escapeHtml(field)}" ${disabled || isDefault ? 'disabled' : ''}>恢复默认</button>
          </div>
        </div>
        ${errText ? `<div class="setting-error" role="alert">${escapeHtml(errText)}</div>` : ''}
      </div>
    `;
  };

  const budgetModeErr = ui.settingsErrors['autonomy:budget_mode'] || '';
  const budgetModeIsDefault = autonomy.budget_mode === defaults.budget_mode;
  const unattendedEnabled = Boolean(ui.snapshot.unattended_proactive_enabled);

  // 名字设置项
  const humanDefault = humanMember?.default_display_name || '我';
  const humanCurrent = humanMember?.display_name || names.human || humanDefault;
  const humanKey = 'name:human';
  const humanShown = Object.hasOwn(ui.settingsDraft, humanKey) ? ui.settingsDraft[humanKey] : humanCurrent;
  const humanErr = ui.settingsErrors[humanKey] || '';
  const humanIsDefault = humanCurrent === humanDefault;

  const memberNameItemsHtml = nativeAgents.length
    ? nativeAgents
        .map((m) => {
          const defName = m.default_display_name || m.display_name;
          const draftKey = `name:${m.member_id}`;
          const shown = Object.hasOwn(ui.settingsDraft, draftKey) ? ui.settingsDraft[draftKey] : m.display_name;
          const err = ui.settingsErrors[draftKey] || '';
          const isDefault = m.display_name === defName && !Object.hasOwn(names.members, m.member_id);
          return `
            <div class="setting-item">
              <div class="setting-item__head">
                <span class="setting-member-label">
                  <span class="avatar-badge avatar-badge--${escapeHtml(m.avatar_key || 'dsh')}">${escapeHtml(m.avatar_char)}</span>
                  <strong>${escapeHtml(m.display_name)}</strong>
                  <span class="platform-chip">${escapeHtml(friendlyPlatformLabel(m))}</span>
                </span>
                <span class="setting-meta">默认：${escapeHtml(defName)}</span>
              </div>
              <div class="setting-item__controls">
                <input
                  type="text"
                  maxlength="24"
                  class="setting-text-input ${err ? 'is-invalid' : ''}"
                  data-setting-input="${escapeHtml(draftKey)}"
                  aria-label="${escapeHtml(m.display_name)}的新名字"
                  placeholder="留空保存可恢复默认「${escapeHtml(defName)}」"
                  value="${escapeHtml(shown)}"
                  ${off}
                />
                <div class="setting-item__btns">
                  <button type="button" class="chip-btn" data-save-name="${escapeHtml(m.member_id)}" ${off}>保存</button>
                  <button type="button" class="chip-btn" data-reset-name="${escapeHtml(m.member_id)}" ${disabled || isDefault ? 'disabled' : ''}>恢复默认</button>
                </div>
              </div>
              ${err ? `<div class="setting-error" role="alert">${escapeHtml(err)}</div>` : ''}
            </div>
          `;
        })
        .join('')
    : '<p class="notice-card__desc" style="margin:6px 0 0;">接入本机 AI 成员后，可在这里修改每位成员在群里的名字。</p>';

  // 额度来源只读汇总（指向成员状态卡片）
  const quotaSourceNotes = [];
  for (const m of nativeAgents) {
    const q = m.quota;
    if (!q) continue;
    const inConfig = typeof q.accounts_in_config === 'number' ? q.accounts_in_config : 0;
    const counted = typeof q.accounts_detected === 'number' ? q.accounts_detected : inConfig;
    if (inConfig > 1 || (q.accounts_ended || 0) > 0) {
      const current = q.current_account?.id ? `（当前在用 ${q.current_account.id}）` : '';
      quotaSourceNotes.push(`${m.display_name}：识别到 ${inConfig} 个账号，${counted} 个计入月额度${current}，月满额 ${counted * 100}%`);
    }
  }

  els.panelSettings.innerHTML = `
    ${
      isAh01
        ? '<div class="timeline-item"><span class="notice-card__desc">历史记录只读视图下不可修改设置。</span></div>'
        : isLive && ui.snapshot.service_unavailable
          ? '<div class="timeline-item"><span class="notice-card__desc">本机服务暂未连接，连上后即可修改设置。</span></div>'
          : ''
    }

    <div class="panel-section">
      <h2 class="panel-section__title">主动发言</h2>

      <div class="setting-item">
        <label class="toggle-row toggle-row--plain">
          <div>
            <strong>安静时主动发言</strong>
            <div class="setting-meta">当前：${unattendedEnabled ? '已开启' : '已关闭'} · 默认：关闭</div>
            <div class="notice-card__desc">只管群里安静时成员是否自己开新话题。关掉不影响你发话后的回复，也不影响成员之间互相接话。</div>
          </div>
          <input type="checkbox" class="toggle-checkbox" id="chk-unattended" ${unattendedEnabled ? 'checked' : ''} ${off} />
        </label>
        ${
          unattendedEnabled
            ? `<div class="setting-item__btns" style="margin-top:6px;"><button type="button" class="chip-btn" data-reset-unattended ${off}>恢复默认（关闭）</button></div>`
            : ''
        }
      </div>

      ${renderQuietHoursHtml(disabled)}

      <div class="setting-item">
        <div class="setting-item__head">
          <strong>${escapeHtml(AUTONOMY_FIELD_LABELS.budget_mode)}</strong>
          <span class="setting-meta">当前：${escapeHtml(BUDGET_MODE_LABELS[autonomy.budget_mode])} · 默认：${escapeHtml(BUDGET_MODE_LABELS[defaults.budget_mode])}</span>
        </div>
        <div class="notice-card__desc">「按时间进度给预算」会按窗口已过去的时间给主动发言预算；「只看上限」则不按时间折算，只看下方额度上限。</div>
        <div class="setting-mode-row" role="group" aria-label="主动发言预算方式">
          <button type="button" class="chip-btn ${autonomy.budget_mode === 'pace' ? 'is-active' : ''}" data-budget-mode="pace" ${off}>按时间进度给预算</button>
          <button type="button" class="chip-btn ${autonomy.budget_mode === 'cap_only' ? 'is-active' : ''}" data-budget-mode="cap_only" ${off}>只看上限</button>
          <button type="button" class="chip-btn" data-reset-autonomy="budget_mode" ${disabled || budgetModeIsDefault ? 'disabled' : ''}>恢复默认</button>
        </div>
        ${budgetModeErr ? `<div class="setting-error" role="alert">${escapeHtml(budgetModeErr)}</div>` : ''}
      </div>

      ${renderNumberSetting({
        field: 'hard_cap_percent',
        desc: '任一额度窗口用到这个比例，就暂停主动发言',
        ...AUTONOMY_LIMITS.hard_cap_percent,
      })}

      ${renderNumberSetting({
        field: 'budget_floor_percent',
        desc:
          autonomy.budget_mode === 'cap_only'
            ? '窗口刚刷新时的起步额度（当前为「只看上限」，切回按时间进度时生效）'
            : '窗口刚刷新时的起步额度，避免刷新初期完全不能主动发言',
        ...AUTONOMY_LIMITS.budget_floor_percent,
      })}

      <details class="settings-advanced" id="settings-advanced" ${ui.settingsAdvancedOpen ? 'open' : ''}>
        <summary class="settings-advanced__summary">高级参数（读数过期、安静等待、加倍上限）</summary>
        <div class="settings-advanced__body">
          ${renderNumberSetting({
            field: 'stale_minutes',
            desc: '额度读数超过这个分钟数没更新，就按未知处理',
            ...AUTONOMY_LIMITS.stale_minutes,
          })}
          ${renderNumberSetting({
            field: 'idle_first_minutes',
            desc: '群里安静多久后，第一次给成员开新话题的机会',
            ...AUTONOMY_LIMITS.idle_first_minutes,
          })}
          ${renderNumberSetting({
            field: 'idle_max_minutes',
            desc: '没人开话题时等待时间会逐步加倍，这是加倍的上限',
            ...AUTONOMY_LIMITS.idle_max_minutes,
          })}
        </div>
      </details>
    </div>

    <div class="panel-section">
      <h2 class="panel-section__title">名字</h2>
      <p class="notice-card__desc" style="margin:0 0 8px;">改后消息流、@ 点名按钮和成员卡都会立刻跟着变；留空保存即可恢复默认。所有名字之间不能重名（不分大小写），也不能包含 @。</p>

      <div class="setting-item">
        <div class="setting-item__head">
          <span class="setting-member-label">
            <span class="avatar-badge avatar-badge--human">${escapeHtml(humanMember?.avatar_char || firstAvatarChar(humanCurrent))}</span>
            <strong>你的名字</strong>
          </span>
          <span class="setting-meta">当前：${escapeHtml(humanCurrent)} · 默认：${escapeHtml(humanDefault)}</span>
        </div>
        <div class="setting-item__controls">
          <input
            type="text"
            maxlength="24"
            class="setting-text-input ${humanErr ? 'is-invalid' : ''}"
            data-setting-input="${escapeHtml(humanKey)}"
            aria-label="你的名字"
            placeholder="留空保存可恢复默认「${escapeHtml(humanDefault)}」"
            value="${escapeHtml(humanShown)}"
            ${off}
          />
          <div class="setting-item__btns">
            <button type="button" class="chip-btn" data-save-name="__human__" ${off}>保存</button>
            <button type="button" class="chip-btn" data-reset-name="__human__" ${disabled || humanIsDefault ? 'disabled' : ''}>恢复默认</button>
          </div>
        </div>
        ${humanErr ? `<div class="setting-error" role="alert">${escapeHtml(humanErr)}</div>` : ''}
      </div>

      ${memberNameItemsHtml}
    </div>

    <div class="panel-section">
      <h2 class="panel-section__title">额度来源（只读）</h2>
      <div class="timeline-item">
        <p class="notice-card__desc" style="margin:0 0 6px;">每位成员的账号数量、当前在用账号、月额度合计与窗口起点来源均由本机服务自动识别，不需要手动填写。</p>
        ${
          quotaSourceNotes.length
            ? `<ul class="notice-card__desc scope-list" style="margin:0 0 8px;">${quotaSourceNotes.map((n) => `<li>${escapeHtml(n)}</li>`).join('')}</ul>`
            : ''
        }
        <button type="button" class="chip-btn" data-action="open-members">去成员状态查看额度详情</button>
      </div>
    </div>
  `;
}

// 休息时段（N08 安静时段，由用户自己设，默认不设）：时段里成员不主动开新话题，你发话照常回复
function renderQuietHoursHtml(disabled) {
  const saved = ui.snapshot.quiet_hours || null;
  const shown = ui.quietDraft || saved || { start: '', end: '' };
  const status = saved
    ? `${saved.start}–${saved.end}${saved.start > saved.end ? '（跨午夜）' : ''}`
    : '未设置';
  const errText = ui.settingsErrors.quiet_hours || '';
  const off = disabled ? 'disabled' : '';
  return `
    <div class="quiet-hours">
      <div class="quiet-hours__head">
        <strong>休息时段</strong>
        <span class="quiet-hours__status ${saved ? 'quiet-hours__status--on' : ''}">${escapeHtml(status)}</span>
      </div>
      <div class="setting-meta">当前：${escapeHtml(status)} · 默认：不设</div>
      <div class="notice-card__desc">时段里成员不主动开新话题；你发话照常回复，你引出的成员互聊也照常。按这台电脑的时间算。</div>
      <div class="quiet-hours__row">
        <div class="quiet-hours__inputs">
          <input type="time" id="quiet-start" aria-label="休息开始时间" value="${escapeHtml(shown.start)}" ${off} />
          <span aria-hidden="true">至</span>
          <input type="time" id="quiet-end" aria-label="休息结束时间" value="${escapeHtml(shown.end)}" ${off} />
        </div>
        <div class="quiet-hours__actions">
          <button type="button" class="chip-btn" data-action="save-quiet" ${off}>保存</button>
          <button type="button" class="chip-btn" data-action="clear-quiet" ${disabled || !saved ? 'disabled' : ''}>恢复默认</button>
        </div>
      </div>
      ${errText ? `<div class="setting-error" role="alert">${escapeHtml(errText)}</div>` : ''}
    </div>
  `;
}

async function applyAutonomyField(field, rawValue) {
  const draftKey = `autonomy:${field}`;
  const settings = getCurrentSettings();
  const check = validateAutonomyField(field, rawValue, settings.autonomy, settings.autonomy_defaults);
  if (!check.ok) {
    ui.settingsErrors[draftKey] = check.error;
    renderSettingsPanel();
    return;
  }
  delete ui.settingsErrors[draftKey];
  try {
    if (ui.mode === DATA_MODE.MOCK) {
      mockTransport.setAutonomy({ [field]: check.value });
    } else if (ui.mode === DATA_MODE.HTTP_LIVE && !ui.snapshot.service_unavailable) {
      await liveTransport.setAutonomy({ [field]: check.value });
    } else {
      return;
    }
    delete ui.settingsDraft[draftKey];
    const label = AUTONOMY_FIELD_LABELS[field] || field;
    const shownVal =
      field === 'budget_mode'
        ? BUDGET_MODE_LABELS[check.effectiveValue]
        : `${check.effectiveValue}${AUTONOMY_LIMITS[field]?.unit || ''}`;
    showToast(check.value === null ? `${label}已恢复默认（${shownVal}）` : `${label}已设为 ${shownVal}`);
  } catch (err) {
    ui.settingsErrors[draftKey] = err.message || '保存失败，请检查输入';
    renderSettingsPanel();
    return;
  }
  renderAll({ scrollToBottom: false });
}

async function applyNameChange(target, rawValue) {
  const isHuman = target === '__human__';
  const draftKey = isHuman ? 'name:human' : `name:${target}`;
  const members = ui.snapshot.members || [];
  const targetMember = isHuman
    ? members.find((m) => m.kind === 'human')
    : members.find((m) => m.member_id === target && m.kind === 'native_agent');
  if (!targetMember) return;
  const defaultName = targetMember.default_display_name || (isHuman ? '我' : targetMember.display_name);

  const check = validateMemberName(rawValue, {
    targetId: targetMember.member_id,
    members,
    defaultName,
  });
  if (!check.ok) {
    ui.settingsErrors[draftKey] = check.error;
    renderSettingsPanel();
    return;
  }
  delete ui.settingsErrors[draftKey];

  const payload = isHuman ? { human: check.value } : { members: { [target]: check.value } };
  try {
    if (ui.mode === DATA_MODE.MOCK) {
      mockTransport.setNames(payload);
    } else if (ui.mode === DATA_MODE.HTTP_LIVE && !ui.snapshot.service_unavailable) {
      await liveTransport.setNames(payload);
    } else {
      return;
    }
    delete ui.settingsDraft[draftKey];
    showToast(
      check.isReset
        ? `已恢复默认名字「${check.effectiveName}」`
        : `名字已改为「${check.effectiveName}」`,
    );
  } catch (err) {
    ui.settingsErrors[draftKey] = err.message || '改名失败，请检查输入';
    renderSettingsPanel();
    return;
  }
  renderAll({ scrollToBottom: false });
}

async function applyQuietHours(quiet) {
  delete ui.settingsErrors.quiet_hours;
  try {
    if (ui.mode === DATA_MODE.MOCK) {
      mockTransport.setQuietHours(quiet);
    } else if (ui.mode === DATA_MODE.HTTP_LIVE && !ui.snapshot.service_unavailable) {
      await liveTransport.setQuietHours(quiet);
    } else {
      return;
    }
    ui.quietDraft = null;
    showToast(quiet ? `休息时段已设为 ${quiet.start}–${quiet.end}` : '休息时段已恢复默认（不设）');
  } catch (err) {
    ui.settingsErrors.quiet_hours = err.message || '设置休息时段失败';
    renderSettingsPanel();
    return;
  }
  renderAll({ scrollToBottom: false });
}

function renderEvidencePanel() {
  const msg =
    (ui.snapshot.messages || []).find((m) => m.message_id === ui.selectedMessageId) ||
    (ui.snapshot.messages || [])[(ui.snapshot.messages || []).length - 1];

  if (!msg) {
    els.panelEvidence.innerHTML = '<p class="notice-card__desc">点击任意消息的「依据」或状态标签，可在此查看作者、受众与各成员处理记录。</p>';
    return;
  }

  const liveEv = ui.selectedLiveEvidence && ui.selectedLiveEvidence.message_id === msg.message_id
    ? ui.selectedLiveEvidence
    : null;

  const nativeOrigin = liveEv?.author?.native_origin || msg.author?.native_origin || null;
  const receiptsList = liveEv?.receipts || msg.receipt?.ah01_receipts || null;
  const attemptsList = liveEv?.attempts || msg.receipt?.ah01_attempts || null;
  const deliveries = liveEv?.receipt?.deliveries || msg.receipt?.deliveries || [];

  const deliveriesHtml =
    deliveries.length > 0
      ? deliveries
          .map((d) => {
            const label = OUTCOME_LABELS[d.outcome_kind] || d.outcome_kind;
            const badgeClass =
              d.outcome_kind === OUTCOME_KIND.REPLIED || d.outcome_kind === OUTCOME_KIND.EFFECT_COMMITTED
                ? 'state-badge--ok'
                : d.outcome_kind === OUTCOME_KIND.UNKNOWN_OUTCOME || d.outcome_kind === OUTCOME_KIND.PENDING
                  ? 'state-badge--warn'
                  : 'state-badge--off';

            const readableEvidence = extractReadableEvidenceSummary(d.native_evidence);
            const readableEvidenceHtml =
              readableEvidence.length > 0
                ? `<div class="evidence-kv">${readableEvidence
                    .map(
                      (item) =>
                        `<span class="kv-key">${escapeHtml(item.key)}</span><span class="evidence-val">${escapeHtml(item.value)}</span>`,
                    )
                    .join('')}</div>`
                : '';

            const rawDeliveryPayload = {
              member_id: d.member_id,
              display_name: d.display_name,
              outcome_kind: d.outcome_kind,
              attempt_id: d.attempt_id ?? null,
              observed_at: d.observed_at ?? null,
              reason: d.reason ?? null,
              native_binding: d.native_binding ?? null,
              native_evidence: d.native_evidence ?? null,
            };

            return `
              <div class="timeline-item">
                <div class="timeline-item__head">
                  <strong>${escapeHtml(currentMemberDisplay(d.member_id, d.display_name).name)}</strong>
                  <span class="state-badge ${badgeClass}">${escapeHtml(label)}</span>
                </div>
                <div class="evidence-kv">
                  <span class="kv-key">记录时间</span><span class="evidence-val">${escapeHtml(formatTime(d.observed_at) || '—')}</span>
                  <span class="kv-key">处理说明</span><span class="evidence-val">${escapeHtml(friendlyDeliveryReason(d))}</span>
                </div>
                ${readableEvidenceHtml}
                <details class="raw-data-details">
                  <summary>原始数据</summary>
                  <pre class="raw-json">${escapeHtml(JSON.stringify(rawDeliveryPayload, null, 2))}</pre>
                </details>
              </div>
            `;
          })
          .join('')
      : '<p class="notice-card__desc">这条消息没有需要转交其他成员的记录，已按原作者保存在群里。</p>';

  const guardsHtml =
    (msg.guard_events || []).length > 0
      ? `
        <div class="panel-section">
          <h2 class="panel-section__title">边界提醒记录</h2>
          ${msg.guard_events
            .map((g) => {
              const gDesc = friendlyGuardSummary(g);
              return `
                <div class="timeline-item">
                  <div class="notice-card__desc">${escapeHtml(gDesc)}</div>
                </div>
              `;
            })
            .join('')}
        </div>
      `
      : '';

  const fullRawPayload = {
    message_id: msg.message_id,
    action_id: msg.action_id ?? null,
    client_request_id: msg.client_request_id ?? null,
    created_at: msg.created_at ?? null,
    authority_version: msg.receipt?.authority_version ?? ui.snapshot.authority_version,
    author: msg.author,
    native_origin: nativeOrigin,
    audience: msg.audience,
    deliveries,
    attempts: attemptsList,
    receipts: receiptsList,
    guard_events: msg.guard_events || [],
  };

  const ah01ReceiptsReadableHtml =
    Array.isArray(receiptsList) && receiptsList.length > 0
      ? `
        <div class="panel-section">
          <h2 class="panel-section__title">处理节点（共 ${receiptsList.length} 步）</h2>
          ${receiptsList
            .map(
              (r, idx) => `
                <div class="timeline-item">
                  <div class="timeline-item__head">
                    <strong>#${idx + 1} ${escapeHtml(AH01_RECEIPT_LABELS[r.kind] || r.kind)}</strong>
                    <span class="mono">${escapeHtml(formatTime(r.timeUtc || r.recorded_at || r.observed_at))}</span>
                  </div>
                </div>
              `,
            )
            .join('')}
        </div>
      `
      : '';

  els.panelEvidence.innerHTML = `
    <div class="panel-section">
      <h2 class="panel-section__title">消息概况</h2>
      <div class="kv-list">
        <span class="kv-key">谁发的</span><span>${escapeHtml(currentMemberDisplay(msg.author.member_id, msg.author.display_name).name)}（${escapeHtml(friendlyPlatformLabel(msg.author))}）</span>
        <span class="kv-key">谁能看到</span><span>${escapeHtml(friendlyAudienceLabel(msg.audience))}</span>
        <span class="kv-key">发送时间</span><span>${escapeHtml(formatTime(msg.created_at) || '—')}</span>
      </div>
    </div>
    <div class="panel-section">
      <h2 class="panel-section__title">成员处理情况</h2>
      ${deliveriesHtml}
    </div>
    ${ah01ReceiptsReadableHtml}
    ${guardsHtml}
    <div class="panel-section">
      <details class="raw-data-details">
        <summary>原始数据（完整记录）</summary>
        <pre class="raw-json">${escapeHtml(JSON.stringify(fullRawPayload, null, 2))}</pre>
      </details>
    </div>
  `;
}

function renderScopePanel() {
  const isAh01 = ui.mode === DATA_MODE.AH01_REAL_READONLY;
  const isLive = ui.mode === DATA_MODE.HTTP_LIVE;

  if (isAh01) {
    const pendingHtml = (ui.snapshot.pending_verification || [])
      .map((item) => `<li>${escapeHtml(item)}</li>`)
      .join('');
    els.panelScope.innerHTML = `
      <div class="panel-section">
        <h2 class="panel-section__title">历史样本说明</h2>
        <div class="timeline-item">
          <p class="notice-card__desc" style="margin:0;">当前显示的是单成员历史只读记录，供核对过往执行过程，不代表当前实时在线。</p>
        </div>
      </div>
      ${
        pendingHtml
          ? `<div class="panel-section">
              <h2 class="panel-section__title">本样本未覆盖项</h2>
              <div class="timeline-item">
                <ul class="notice-card__desc" style="margin:0;padding-left:16px;">${pendingHtml}</ul>
              </div>
            </div>`
          : ''
      }
    `;
    return;
  }

  if (isLive) {
    els.panelScope.innerHTML = `
      <div class="panel-section">
        <h2 class="panel-section__title">当前公共群说明</h2>
        <div class="timeline-item">
          <ul class="notice-card__desc scope-list">
            <li>同一台主机上的唯一公共群，你与在线 AI 成员在同一处自然交流。</li>
            <li>支持 @点名、引用具体消息、成员间自然承接，也允许成员在无补充时保持安静。</li>
            <li>默认关闭安静时主动发言（只管群里安静时是否自己开新话题）；本机草稿只保存在本机，绝不会自动发出。</li>
          </ul>
        </div>
      </div>
      <div class="panel-section">
        <h2 class="panel-section__title">范围简报</h2>
        <div class="timeline-item">
          <p class="notice-card__desc" style="margin:0 0 8px;">可查看一次可跳过的顶部范围简报，不会遮挡输入框，也不改动任何权限或草稿。</p>
          <button type="button" class="btn-secondary" data-action="trigger-briefing">展示一次范围简报</button>
        </div>
      </div>
    `;
    return;
  }

  const sc = SCENARIOS.find((s) => s.id === mockTransport.scenarioId);
  els.panelScope.innerHTML = `
    <div class="panel-section">
      <h2 class="panel-section__title">当前演示场景</h2>
      <div class="timeline-item">
        <strong>${escapeHtml(sc?.name || '')}</strong>
        <p class="notice-card__desc" style="margin:6px 0 0;">${escapeHtml(sc?.shortDesc || '')}</p>
      </div>
    </div>
    <div class="panel-section">
      <h2 class="panel-section__title">范围简报</h2>
      <div class="timeline-item">
        <p class="notice-card__desc" style="margin:0 0 8px;">展示一次轻量可跳过简报，有故障或降级提示时自动收成单行，不压住聊天区，不丢草稿与焦点。</p>
        <button type="button" class="btn-secondary" data-action="trigger-briefing">展示一次范围简报</button>
      </div>
    </div>
  `;
}

function renderAll({ scrollToBottom = false } = {}) {
  reconcileDraftQuoteWithSnapshot(ui.snapshot);
  syncMentionsWithSnapshotText();
  renderEngineeringDetails();
  renderTopbar();
  renderInlineNotices();
  renderMessages(scrollToBottom);
  renderOutbox();
  renderComposerState();
  renderInspector();
  trackConnection();
}

async function connectLiveMode({ quiet = false, isBootstrap = false } = {}) {
  if (ui.reconnecting) return;
  ui.reconnecting = true;
  ui.mode = DATA_MODE.HTTP_LIVE;
  if (!quiet) {
    ui.selectedMessageId = null;
    ui.selectedLiveEvidence = null;
  }
  const firstConnection = ui.wasOffline === null;
  try {
    const snap = await liveTransport.connect();
    ui.snapshot = snap;
    ui.networkSuspectUntil = 0;
    renderAll({ scrollToBottom: firstConnection }); // 重连时不打断正在看上面的人
    // 刚打开页面时不弹多余提示（顶栏已有状态）；用户手动切入或重试时才提示
    if (!quiet && firstConnection && !isBootstrap) showToast('已连接到本机公共群');
  } catch (err) {
    liveTransport.disconnect();
    if (quiet) return;
    ui.snapshot = {
      group_id: 'public_group_main',
      title: '唯一公共群',
      data_mode: DATA_MODE.HTTP_LIVE,
      server_mode: 'unavailable',
      service_unavailable: true,
      service_error: err.message,
      stream_status: STREAM_STATUS.DISCONNECTED,
      unattended_proactive_enabled: false,
      authority_version: 0,
      cursor: null,
      members: [],
      messages: [],
    };
    renderAll({ scrollToBottom: false });
    // 刚打开页面时顶部横幅已明确展示未连接状态，不再额外弹 Toast 遮挡
    if (!isBootstrap) showToast('本机公共群服务暂未连接，正在自动重试');
  } finally {
    ui.reconnecting = false;
  }
}

// 服务连不上时定时重试；浏览器恢复联网时立刻试一次。消息推送断开由 EventSource 自己重连。
function retryLiveIfUnavailable() {
  if (ui.mode === DATA_MODE.HTTP_LIVE && ui.snapshot.service_unavailable && !ui.reconnecting) {
    connectLiveMode({ quiet: true });
  }
}

async function switchMode(nextMode) {
  if (nextMode === ui.mode) return;
  // 换模式不算断开或恢复；各模式的排队互不相通
  ui.wasOffline = null;
  ui.queueStop = null;
  ui.networkSuspectUntil = 0;
  if (ui.mode === DATA_MODE.HTTP_LIVE) {
    liveTransport.disconnect();
  }

  if (nextMode === DATA_MODE.HTTP_LIVE) {
    await connectLiveMode();
    return;
  }

  if (nextMode === DATA_MODE.AH01_REAL_READONLY) {
    try {
      const realSnap = await ah01Transport.loadSnapshot();
      ui.mode = DATA_MODE.AH01_REAL_READONLY;
      ui.snapshot = realSnap;
      ui.selectedMessageId = realSnap.messages[0]?.message_id || null;
      ui.selectedLiveEvidence = null;
      ui.activeTab = 'evidence';
      renderAll({ scrollToBottom: false });
      showToast('已切换到历史记录只读视图');
    } catch (err) {
      showToast(`无法加载历史记录：${err.message}`);
    }
    return;
  }

  ui.mode = DATA_MODE.MOCK;
  ui.snapshot = mockTransport.getSnapshot();
  ui.selectedMessageId = null;
  ui.selectedLiveEvidence = null;
  renderAll({ scrollToBottom: true });
  showToast('已切回演示样本（本机草稿已保留）');
}

async function handleSend() {
  if (ui.mode === DATA_MODE.AH01_REAL_READONLY || ui.isSending) return;
  const text = els.composerInput.value;
  if (!text.trim()) return;

  // 同一次发送稳定复用 client_request_id，发送前先持久化防丢
  if (!ui.pendingClientRequestId) {
    ui.pendingClientRequestId = generateClientRequestId();
    persistDraft(ui.draftExplicitSaved, { resetRequestId: false });
  }
  const clientRequestId = ui.pendingClientRequestId;

  // 连不上，或前面还有没发完的排队消息：这条也进排队，保证先后顺序
  if (isOffline() || (currentOutbox()?.size || 0) > 0) {
    enqueueComposer(clientRequestId);
    return;
  }

  ui.isSending = true;
  renderComposerState();

  let result;
  let networkFailed = false;
  try {
    if (ui.mode === DATA_MODE.HTTP_LIVE) {
      result = await liveTransport.sendMessage({
        clientRequestId,
        body: text,
        mentionedIds: ui.mentionedIds,
        replyTo: ui.replyTo,
      });
    } else {
      result = mockTransport.sendMessage({
        clientRequestId,
        body: text,
        mentionedIds: ui.mentionedIds,
        replyTo: ui.replyTo,
      });
    }
  } catch {
    networkFailed = true;
  } finally {
    ui.isSending = false;
  }

  // 请求没能确认送达：不知道服务收没收到，按排队处理，恢复后先核对再用同一请求号补发，不会重复
  if (networkFailed) {
    ui.networkSuspectUntil = Date.now() + RECONNECT_INTERVAL_MS;
    setTimeout(() => renderAll({ scrollToBottom: false }), RECONNECT_INTERVAL_MS + 50);
    enqueueComposer(clientRequestId);
    return;
  }

  if (!result.ok) {
    renderComposerState();
    const friendlyError =
      result.code === 'no_live_member'
        ? '现在没有可用的成员，消息暂时发不出去，草稿已保留在本机'
        : result.error || '消息暂时发不出去，草稿已保留在本机';
    showToast(friendlyError);
    return;
  }

  // 发送受理成功，清除本机草稿与复用号
  clearComposer();
  ui.selectedMessageId = result.message?.message_id || null;
  renderAll({ scrollToBottom: true });
  if (result.deduplicated) {
    showToast('已沿用同一条发送记录，未重复发出');
  }
}

async function inspectMessage(messageId) {
  ui.selectedMessageId = messageId;
  ui.selectedLiveEvidence = null;
  ui.drawerOpen = true;
  ui.activeTab = 'evidence';
  renderAll({ scrollToBottom: false });

  if (ui.mode === DATA_MODE.HTTP_LIVE && !ui.snapshot.service_unavailable) {
    try {
      const ev = await liveTransport.fetchMessageEvidence(messageId);
      if (ev && ui.selectedMessageId === messageId) {
        ui.selectedLiveEvidence = ev;
        renderEvidencePanel();
      }
    } catch {
      // 404 已返回 null，其余错误保留现有快照显示
    }
  }
}

function bindEvents() {
  mockTransport.subscribe((snap) => {
    if (ui.mode !== DATA_MODE.MOCK) return;
    ui.snapshot = snap;
    renderAll({ scrollToBottom: false }); // 是否贴底由 renderMessages 按当前位置决定
  });

  liveTransport.subscribe((snap) => {
    if (ui.mode !== DATA_MODE.HTTP_LIVE) return;
    ui.snapshot = snap;
    if (!snap.service_unavailable && ui.replyTo &&
        !snap.messages?.some((message) => message.message_id === ui.replyTo.message_id)) {
      ui.replyTo = null;
      persistDraft(ui.draftExplicitSaved, { resetRequestId: true });
    }
    // 若当前选中的消息已被 removed_message_ids 移除，立刻清除选中态避免残留
    if (
      ui.selectedMessageId &&
      !(snap.messages || []).some((m) => m.message_id === ui.selectedMessageId)
    ) {
      ui.selectedMessageId = null;
      ui.selectedLiveEvidence = null;
    }
    renderAll({ scrollToBottom: false });
  });

  els.btnModeMock.addEventListener('click', () => switchMode(DATA_MODE.MOCK));
  els.btnModeAh01.addEventListener('click', () => switchMode(DATA_MODE.AH01_REAL_READONLY));
  els.btnModeLive.addEventListener('click', () => switchMode(DATA_MODE.HTTP_LIVE));

  els.scenarioSelect.addEventListener('change', (e) => {
    ui.selectedMessageId = null;
    ui.quietDraft = null;
    ui.settingsDraft = {};
    ui.settingsErrors = {};
    ui.snapshot = mockTransport.loadScenario(e.target.value);
    renderAll({ scrollToBottom: true });
    showToast('已切换演示场景（本机草稿已保留）');
  });

  els.btnResetScenario.addEventListener('click', () => {
    ui.selectedMessageId = null;
    ui.quietDraft = null;
    ui.settingsDraft = {};
    ui.settingsErrors = {};
    ui.snapshot = mockTransport.loadScenario(mockTransport.scenarioId);
    renderAll({ scrollToBottom: true });
    showToast('当前演示场景已重置');
  });

  els.btnToggleDrawer.addEventListener('click', () => {
    setDrawerOpen(!ui.drawerOpen);
  });

  els.btnCloseDrawer.addEventListener('click', () => {
    setDrawerOpen(false);
  });

  els.drawerBackdrop.addEventListener('click', () => {
    setDrawerOpen(false);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && ui.drawerOpen) {
      setDrawerOpen(false);
    }
  });

  window.addEventListener('resize', () => {
    renderTopbar();
  });

  els.readinessPill.addEventListener('click', () => {
    ui.drawerOpen = true;
    ui.activeTab = 'members';
    renderTopbar();
    renderInspector();
  });

  for (const btn of els.tabButtons) {
    btn.addEventListener('click', () => {
      ui.activeTab = btn.dataset.tab;
      renderInspector();
    });
  }

  els.inlineNotices.addEventListener('click', (e) => {
    const dismissBtn = e.target.closest('[data-action="dismiss-briefing"]');
    if (dismissBtn) {
      ui.briefingDismissedOnce = true;
      ui.showBriefingDemo = false;
      ui.briefingExpanded = false;
      try {
        window.localStorage.setItem(BRIEFING_STORAGE_KEY, '1');
      } catch {
        // ignore
      }
      renderInlineNotices();
      showToast('已跳过本次范围简报（未改动任何权限或草稿）');
      return;
    }

    if (e.target.closest('[data-action="expand-briefing"]')) {
      ui.briefingExpanded = true;
      renderInlineNotices();
      return;
    }

    if (e.target.closest('[data-action="collapse-briefing"]')) {
      ui.briefingExpanded = false;
      renderInlineNotices();
      return;
    }

    if (e.target.closest('[data-action="open-members"]')) {
      ui.drawerOpen = true;
      ui.activeTab = 'members';
      renderTopbar();
      renderInspector();
      return;
    }

    const retryLive = e.target.closest('[data-action="retry-live"]');
    if (retryLive) {
      connectLiveMode();
    }
  });

  els.messageStream.addEventListener('scroll', () => {
    if (stream.unread > 0 && isStreamAtBottom()) stream.unread = 0;
    renderJumpLatest();
  }, { passive: true });
  els.jumpLatest?.addEventListener('click', () => scrollStreamToBottom('smooth'));

  els.messageStream.addEventListener('click', (e) => {
    if (e.target.closest('[data-action="open-members"]')) {
      ui.drawerOpen = true;
      ui.activeTab = 'members';
      renderTopbar();
      renderInspector();
      return;
    }

    if (e.target.closest('[data-action="retry-live"]')) {
      connectLiveMode();
      return;
    }

    if (e.target.closest('[data-action="focus-composer"]')) {
      els.composerInput.focus();
      return;
    }

    const quoteBtn = e.target.closest('[data-quote-id]');
    if (quoteBtn && ui.mode !== DATA_MODE.AH01_REAL_READONLY) {
      const msg = ui.snapshot.messages.find((m) => m.message_id === quoteBtn.dataset.quoteId);
      if (msg) {
        ui.replyTo = {
          message_id: msg.message_id,
          author_name: msg.author.display_name,
          excerpt: msg.body.slice(0, 60),
        };
        persistDraft(false, { resetRequestId: true });
        els.composerInput.focus();
      }
      return;
    }

    const inspectBtn = e.target.closest('[data-inspect-id]');
    if (inspectBtn) {
      inspectMessage(inspectBtn.dataset.inspectId);
      return;
    }

    const jumpBtn = e.target.closest('[data-jump-id]');
    if (jumpBtn) {
      const targetEl = els.messageStream.querySelector(
        `[data-message-id="${CSS.escape(jumpBtn.dataset.jumpId)}"] .msg-card`,
      );
      if (targetEl) {
        targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        targetEl.classList.remove('msg-card--flash');
        void targetEl.offsetWidth;
        targetEl.classList.add('msg-card--flash');
      }
    }
  });

  // P0-2：点胶囊插入或移除正文中的「@名字」，与输入框双向同步
  els.mentionChips.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-mention-id]');
    if (!chip) return;
    const id = chip.dataset.mentionId;
    const agent = getNativeAgents().find((m) => m.member_id === id);
    if (!agent) return;

    if (ui.mentionedIds.includes(id)) {
      removeMentionFromInput(agent.display_name);
    } else {
      insertMentionIntoInput(agent.display_name);
    }
    syncMentionsWithSnapshotText();
    persistDraft(false, { resetRequestId: true });
    els.composerInput.focus();
  });

  els.btnClearQuote.addEventListener('click', () => {
    ui.replyTo = null;
    persistDraft(false, { resetRequestId: true });
  });

  // 输入内容变动即双向同步 @点名胶囊，并重置 pendingClientRequestId 避免复用冲突
  els.composerInput.addEventListener('input', () => {
    syncMentionsWithSnapshotText();
    persistDraft(false, { resetRequestId: true });
  });

  els.composerInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (!els.btnSend.disabled) {
        handleSend();
      } else if (els.composerInput.value.trim()) {
        persistDraft(true, { resetRequestId: false });
        const totalNative = getNativeAgents().length;
        showToast(
          totalNative === 0
            ? '尚未接入成员，已为你保存本机草稿'
            : '现在没有可用的成员，已为你保存本机草稿',
        );
      }
    }
  });

  els.btnSaveDraft.addEventListener('click', () => {
    if (!els.composerInput.value.trim() && !ui.replyTo) {
      showToast('请输入内容后再保存本机草稿');
      return;
    }
    persistDraft(true, { resetRequestId: false });
    showToast('已保存为本机草稿（未发出，绝不会自动发送）');
  });

  els.btnClearDraft.addEventListener('click', () => {
    els.composerInput.value = '';
    ui.mentionedIds = [];
    ui.replyTo = null;
    ui.pendingClientRequestId = null;
    ui.draftExplicitSaved = false;
    ui.draftUpdatedAt = null;
    draftStore.clear();
    renderComposerState();
    showToast('已清空本机草稿');
  });

  els.btnSend.addEventListener('click', handleSend);

  // 排队消息：重试、移回输入框修改、删除
  els.outbox.addEventListener('click', (e) => {
    const outbox = currentOutbox();
    if (!outbox) return;
    const retryBtn = e.target.closest('[data-outbox-retry]');
    if (retryBtn) {
      outbox.retry(retryBtn.dataset.outboxRetry);
      ui.queueStop = null;
      renderAll({ scrollToBottom: false });
      scheduleFlush();
      return;
    }
    const removeBtn = e.target.closest('[data-outbox-remove]');
    if (removeBtn) {
      outbox.remove(removeBtn.dataset.outboxRemove);
      ui.queueStop = null;
      renderAll({ scrollToBottom: false });
      showToast('已移除这条排队消息');
      scheduleFlush();
      return;
    }
    const editBtn = e.target.closest('[data-outbox-edit]');
    if (editBtn) {
      if (els.composerInput.value.trim()) {
        showToast('输入框里还有草稿，请先清空或排队发送，再移回');
        return;
      }
      const item = outbox.list().find((entry) => entry.id === editBtn.dataset.outboxEdit);
      if (!item || item.state === OUTBOX_STATE.SENDING) return;
      outbox.remove(item.id);
      els.composerInput.value = item.body;
      ui.mentionedIds = [...item.mentionedIds];
      ui.replyTo = item.replyToId ? { message_id: item.replyToId } : null;
      // 移回来就成了草稿，再发时领新的请求号
      persistDraft(false, { resetRequestId: true });
      ui.queueStop = null;
      renderAll({ scrollToBottom: false });
      els.composerInput.focus();
      showToast('已移回输入框，现为本机草稿（不会自动发出）');
    }
  });

  window.addEventListener('online', () => {
    ui.networkSuspectUntil = 0;
    retryLiveIfUnavailable();
    renderAll({ scrollToBottom: false });
  });
  window.addEventListener('offline', () => renderAll({ scrollToBottom: false }));
  setInterval(retryLiveIfUnavailable, RECONNECT_INTERVAL_MS);

  els.inspectorDrawer.addEventListener('click', (e) => {
    const simBtn = e.target.closest('[data-sim-member]');
    if (simBtn && ui.mode === DATA_MODE.MOCK) {
      mockTransport.setMemberAvailability(simBtn.dataset.simMember, simBtn.dataset.simAvail);
      return;
    }

    const streamBtn = e.target.closest('[data-sim-stream]');
    if (streamBtn && ui.mode === DATA_MODE.MOCK) {
      mockTransport.setStreamStatus(
        streamBtn.dataset.simStream === 'disconnected' ? STREAM_STATUS.DISCONNECTED : STREAM_STATUS.CONNECTED,
      );
      return;
    }

    const viewerBtn = e.target.closest('[data-sim-viewer]');
    if (viewerBtn && ui.mode === DATA_MODE.MOCK) {
      ui.selectedMessageId = null;
      ui.snapshot = mockTransport.setViewer(viewerBtn.dataset.simViewer);
      renderAll({ scrollToBottom: false });
      showToast(
        viewerBtn.dataset.simViewer === 'viewer_guest'
          ? '已切换至无权读者视角'
          : '已切回有权本机用户视角（甲）',
      );
      return;
    }

    const pullChanges = e.target.closest('[data-action="pull-changes"]');
    if (pullChanges && ui.mode === DATA_MODE.HTTP_LIVE) {
      liveTransport.pullChanges().then(() => showToast('已同步最新记录')).catch(() => showToast('同步失败，请稍后重试'));
      return;
    }

    const retryLive = e.target.closest('[data-action="retry-live"]');
    if (retryLive && ui.mode === DATA_MODE.HTTP_LIVE) {
      connectLiveMode();
      return;
    }

    const triggerBriefing = e.target.closest('[data-action="trigger-briefing"]');
    if (triggerBriefing) {
      ui.briefingDismissedOnce = false;
      ui.showBriefingDemo = true;
      ui.briefingExpanded = false;
      renderInlineNotices();
      showToast('已在顶部展示范围简报');
      return;
    }

    if (e.target.closest('[data-action="open-settings"]')) {
      ui.activeTab = 'settings';
      renderInspector();
      return;
    }

    if (e.target.closest('[data-action="open-members"]')) {
      ui.activeTab = 'members';
      renderInspector();
      return;
    }

    if (e.target.closest('[data-reset-unattended]')) {
      const chk = els.inspectorDrawer.querySelector('#chk-unattended');
      if (chk) {
        chk.checked = false;
        chk.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return;
    }

    const budgetModeBtn = e.target.closest('[data-budget-mode]');
    if (budgetModeBtn) {
      applyAutonomyField('budget_mode', budgetModeBtn.dataset.budgetMode);
      return;
    }

    const saveAutonomyBtn = e.target.closest('[data-save-autonomy]');
    if (saveAutonomyBtn) {
      const field = saveAutonomyBtn.dataset.saveAutonomy;
      const input = els.inspectorDrawer.querySelector(`[data-setting-input="autonomy:${CSS.escape(field)}"]`);
      applyAutonomyField(field, input ? input.value : '');
      return;
    }

    const resetAutonomyBtn = e.target.closest('[data-reset-autonomy]');
    if (resetAutonomyBtn) {
      applyAutonomyField(resetAutonomyBtn.dataset.resetAutonomy, null);
      return;
    }

    const saveNameBtn = e.target.closest('[data-save-name]');
    if (saveNameBtn) {
      const target = saveNameBtn.dataset.saveName;
      const key = target === '__human__' ? 'name:human' : `name:${target}`;
      const input = els.inspectorDrawer.querySelector(`[data-setting-input="${CSS.escape(key)}"]`);
      applyNameChange(target, input ? input.value : '');
      return;
    }

    const resetNameBtn = e.target.closest('[data-reset-name]');
    if (resetNameBtn) {
      applyNameChange(resetNameBtn.dataset.resetName, null);
      return;
    }
  });

  // 设置输入草稿与高级参数折叠态：避免快照刷新把正在填的值冲掉
  els.inspectorDrawer.addEventListener('input', (e) => {
    if (e.target.id === 'quiet-start' || e.target.id === 'quiet-end') {
      ui.quietDraft = {
        start: els.inspectorDrawer.querySelector('#quiet-start')?.value || '',
        end: els.inspectorDrawer.querySelector('#quiet-end')?.value || '',
      };
      delete ui.settingsErrors.quiet_hours;
      return;
    }
    const key = e.target.dataset?.settingInput;
    if (key) {
      ui.settingsDraft[key] = e.target.value;
      if (ui.settingsErrors[key]) {
        delete ui.settingsErrors[key];
        e.target.classList.remove('is-invalid');
        const errEl = e.target.closest('.setting-item')?.querySelector('.setting-error');
        if (errEl) errEl.remove();
      }
    }
  });

  els.inspectorDrawer.addEventListener(
    'toggle',
    (e) => {
      if (e.target.id === 'settings-advanced') {
        ui.settingsAdvancedOpen = Boolean(e.target.open);
      }
    },
    true,
  );

  els.inspectorDrawer.addEventListener('click', (e) => {
    if (e.target.closest('[data-action="save-quiet"]')) {
      const start = els.inspectorDrawer.querySelector('#quiet-start')?.value || '';
      const end = els.inspectorDrawer.querySelector('#quiet-end')?.value || '';
      if (!start || !end) {
        ui.settingsErrors.quiet_hours = '请填好开始和结束时间';
        renderSettingsPanel();
        return;
      }
      if (start === end) {
        ui.settingsErrors.quiet_hours = '开始和结束时间不能相同';
        renderSettingsPanel();
        return;
      }
      applyQuietHours({ start, end });
    } else if (e.target.closest('[data-action="clear-quiet"]')) {
      applyQuietHours(null);
    }
  });

  els.inspectorDrawer.addEventListener('change', async (e) => {
    if (e.target.id === 'chk-unattended') {
      if (ui.mode === DATA_MODE.MOCK) {
        mockTransport.setUnattendedProactive(e.target.checked);
        showToast(
          e.target.checked
            ? '已开启安静时主动发言（演示，仅在群里安静时生效）'
            : '已关闭安静时主动发言（你发话与成员互聊不受影响）',
        );
      } else if (ui.mode === DATA_MODE.HTTP_LIVE && !ui.snapshot.service_unavailable) {
        try {
          const actual = await liveTransport.setUnattendedProactive(e.target.checked);
          showToast(
            actual
              ? '已开启安静时主动发言（仅在群里安静时生效）'
              : '已关闭安静时主动发言（你发话与成员互聊不受影响）',
          );
        } catch (err) {
          e.target.checked = ui.snapshot.unattended_proactive_enabled;
          showToast(err.message);
        }
      }
    }
  });
}

initScenarioSelector();
hydrateLocalDraft();
try {
  ui.briefingDismissedOnce = window.localStorage.getItem(BRIEFING_STORAGE_KEY) === '1';
} catch {
  ui.briefingDismissedOnce = false;
}
bindEvents();

// 若当前页面由同源真实公共群 host 提供服务（如 /lab/open 已种下同源 Cookie），自动切入 v0.2 live 模式；
// 否则静默保留模拟入口，绝不自动派发本机草稿。
(async function bootstrapApp() {
  try {
    const snap = await liveTransport.fetchSnapshot();
    if (snap && snap.group_id) {
      ui.bootstrapped = true;
      await connectLiveMode({ isBootstrap: true });
      return;
    }
  } catch {
    // 非同源 live host 保持演示模式
  }
  ui.bootstrapped = true;
  renderAll({ scrollToBottom: true });
})();
