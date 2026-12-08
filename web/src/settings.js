/**
 * 群设置模型、默认值、就地校验与后端错误转人话
 * 字段名、默认值和范围严格对齐 团队/设置项清单-v0.1.md
 */

export const AUTONOMY_DEFAULTS = Object.freeze({
  hard_cap_percent: 90,
  budget_mode: 'pace',
  budget_floor_percent: 5,
  stale_minutes: 15,
  idle_first_minutes: 10,
  idle_max_minutes: 240,
});

export const AUTONOMY_FIELD_LABELS = Object.freeze({
  hard_cap_percent: '额度上限',
  budget_mode: '主动发言预算方式',
  budget_floor_percent: '窗口刚刷新起步比例',
  stale_minutes: '读数过期时间',
  idle_first_minutes: '安静多久给第一次机会',
  idle_max_minutes: '没人开口时的加倍上限',
});

export const BUDGET_MODE_LABELS = Object.freeze({
  pace: '按时间进度给预算',
  cap_only: '只看上限',
});

export const AUTONOMY_LIMITS = Object.freeze({
  hard_cap_percent: { min: 50, max: 95, unit: '%' },
  budget_floor_percent: { min: 0, max: 20, unit: '%' },
  stale_minutes: { min: 5, max: 60, unit: ' 分钟' },
  idle_first_minutes: { min: 2, max: 120, unit: ' 分钟' },
  idle_max_minutes: { min: 2, max: 1440, unit: ' 分钟' },
});

export function firstAvatarChar(name) {
  const chars = [...String(name || '').trim()];
  return chars[0] || '?';
}

export function normalizeSettings(rawSettings, members = []) {
  const rawDefaults = rawSettings?.autonomy_defaults || {};
  const autonomyDefaults = {
    hard_cap_percent:
      typeof rawDefaults.hard_cap_percent === 'number'
        ? rawDefaults.hard_cap_percent
        : AUTONOMY_DEFAULTS.hard_cap_percent,
    budget_mode:
      rawDefaults.budget_mode === 'pace' || rawDefaults.budget_mode === 'cap_only'
        ? rawDefaults.budget_mode
        : AUTONOMY_DEFAULTS.budget_mode,
    budget_floor_percent:
      typeof rawDefaults.budget_floor_percent === 'number'
        ? rawDefaults.budget_floor_percent
        : AUTONOMY_DEFAULTS.budget_floor_percent,
    stale_minutes:
      typeof rawDefaults.stale_minutes === 'number'
        ? rawDefaults.stale_minutes
        : AUTONOMY_DEFAULTS.stale_minutes,
    idle_first_minutes:
      typeof rawDefaults.idle_first_minutes === 'number'
        ? rawDefaults.idle_first_minutes
        : AUTONOMY_DEFAULTS.idle_first_minutes,
    idle_max_minutes:
      typeof rawDefaults.idle_max_minutes === 'number'
        ? rawDefaults.idle_max_minutes
        : AUTONOMY_DEFAULTS.idle_max_minutes,
  };

  const rawAutonomy = rawSettings?.autonomy || {};
  const autonomy = {
    hard_cap_percent:
      typeof rawAutonomy.hard_cap_percent === 'number'
        ? rawAutonomy.hard_cap_percent
        : autonomyDefaults.hard_cap_percent,
    budget_mode:
      rawAutonomy.budget_mode === 'pace' || rawAutonomy.budget_mode === 'cap_only'
        ? rawAutonomy.budget_mode
        : autonomyDefaults.budget_mode,
    budget_floor_percent:
      typeof rawAutonomy.budget_floor_percent === 'number'
        ? rawAutonomy.budget_floor_percent
        : autonomyDefaults.budget_floor_percent,
    stale_minutes:
      typeof rawAutonomy.stale_minutes === 'number'
        ? rawAutonomy.stale_minutes
        : autonomyDefaults.stale_minutes,
    idle_first_minutes:
      typeof rawAutonomy.idle_first_minutes === 'number'
        ? rawAutonomy.idle_first_minutes
        : autonomyDefaults.idle_first_minutes,
    idle_max_minutes:
      typeof rawAutonomy.idle_max_minutes === 'number'
        ? rawAutonomy.idle_max_minutes
        : autonomyDefaults.idle_max_minutes,
  };

  const humanMember = (members || []).find((m) => m.kind === 'human');
  const rawNames = rawSettings?.names || {};
  const rawMemberNames = rawNames.members && typeof rawNames.members === 'object' ? rawNames.members : {};
  const memberNames = {};
  for (const [id, val] of Object.entries(rawMemberNames)) {
    if (typeof val === 'string' && val.trim()) {
      memberNames[id] = val.trim();
    }
  }

  return {
    autonomy,
    autonomy_defaults: autonomyDefaults,
    names: {
      human:
        typeof rawNames.human === 'string' && rawNames.human.trim()
          ? rawNames.human.trim()
          : humanMember?.display_name || '我',
      members: memberNames,
    },
  };
}

function parseStrictInteger(raw) {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) ? raw : null;
  }
  const text = String(raw ?? '').trim();
  if (!/^-?\d+$/.test(text)) return null;
  const num = Number(text);
  return Number.isSafeInteger(num) ? num : null;
}

/**
 * 校验单个自主发言字段；传入 null 表示恢复默认。
 */
export function validateAutonomyField(field, rawValue, currentAutonomy = AUTONOMY_DEFAULTS, defaults = AUTONOMY_DEFAULTS) {
  if (!Object.hasOwn(AUTONOMY_DEFAULTS, field)) {
    return { ok: false, code: 'invalid_autonomy', field, error: '不支持这个设置项' };
  }

  const label = AUTONOMY_FIELD_LABELS[field] || field;
  const effectiveDefault = defaults[field] ?? AUTONOMY_DEFAULTS[field];

  if (rawValue === null) {
    if (field === 'idle_first_minutes' && effectiveDefault > currentAutonomy.idle_max_minutes) {
      return {
        ok: false,
        code: 'invalid_autonomy',
        field,
        error: `默认值（${effectiveDefault} 分钟）不能大于当前的加倍上限（${currentAutonomy.idle_max_minutes} 分钟），请先调大加倍上限`,
      };
    }
    if (field === 'idle_max_minutes' && effectiveDefault < currentAutonomy.idle_first_minutes) {
      return {
        ok: false,
        code: 'invalid_autonomy',
        field,
        error: `默认值（${effectiveDefault} 分钟）不能小于当前的首次等待时间（${currentAutonomy.idle_first_minutes} 分钟），请先调小首次等待时间`,
      };
    }
    return { ok: true, value: null, effectiveValue: effectiveDefault };
  }

  if (field === 'budget_mode') {
    if (rawValue !== 'pace' && rawValue !== 'cap_only') {
      return {
        ok: false,
        code: 'invalid_autonomy',
        field,
        error: '预算方式只能在「按时间进度给预算」和「只看上限」之间选一个',
      };
    }
    return { ok: true, value: rawValue, effectiveValue: rawValue };
  }

  const limits = AUTONOMY_LIMITS[field];
  const parsed = parseStrictInteger(rawValue);
  if (parsed === null) {
    return {
      ok: false,
      code: 'invalid_autonomy',
      field,
      error: `${label}请填写整数`,
    };
  }

  if (field === 'idle_max_minutes') {
    const minVal = Math.max(limits.min, currentAutonomy.idle_first_minutes ?? AUTONOMY_DEFAULTS.idle_first_minutes);
    if (parsed < minVal) {
      return {
        ok: false,
        code: 'invalid_autonomy',
        field,
        error: `加倍上限不能小于「安静多久给第一次机会」（当前 ${minVal} 分钟）`,
      };
    }
    if (parsed > limits.max) {
      return {
        ok: false,
        code: 'invalid_autonomy',
        field,
        error: `加倍上限最大为 ${limits.max} 分钟`,
      };
    }
    return { ok: true, value: parsed, effectiveValue: parsed };
  }

  if (parsed < limits.min || parsed > limits.max) {
    return {
      ok: false,
      code: 'invalid_autonomy',
      field,
      error: `${label}需在 ${limits.min}–${limits.max}${limits.unit} 之间`,
    };
  }

  if (field === 'idle_first_minutes' && parsed > (currentAutonomy.idle_max_minutes ?? AUTONOMY_DEFAULTS.idle_max_minutes)) {
    return {
      ok: false,
      code: 'invalid_autonomy',
      field,
      error: `首次等待时间不能大于加倍上限（当前 ${currentAutonomy.idle_max_minutes} 分钟），请先调大加倍上限`,
    };
  }

  return { ok: true, value: parsed, effectiveValue: parsed };
}

/**
 * 校验一次可含多字段的 autonomy 变更（支持同时调 idle_first_minutes 与 idle_max_minutes）。
 */
export function validateAutonomyPatch(partial, currentAutonomy = AUTONOMY_DEFAULTS, defaults = AUTONOMY_DEFAULTS) {
  if (!partial || typeof partial !== 'object') {
    return { ok: false, code: 'invalid_autonomy', field: 'autonomy', error: '请填写要修改的设置项' };
  }
  const next = { ...AUTONOMY_DEFAULTS, ...currentAutonomy };
  const cleaned = {};

  for (const [field, raw] of Object.entries(partial)) {
    if (!Object.hasOwn(AUTONOMY_DEFAULTS, field)) {
      return { ok: false, code: 'invalid_autonomy', field, error: '不支持这个设置项' };
    }
    if (raw === null) {
      cleaned[field] = null;
      next[field] = defaults[field] ?? AUTONOMY_DEFAULTS[field];
      continue;
    }
    if (field === 'budget_mode') {
      if (raw !== 'pace' && raw !== 'cap_only') {
        return {
          ok: false,
          code: 'invalid_autonomy',
          field,
          error: '预算方式只能在「按时间进度给预算」和「只看上限」之间选一个',
        };
      }
      cleaned[field] = raw;
      next[field] = raw;
      continue;
    }
    const parsed = parseStrictInteger(raw);
    const label = AUTONOMY_FIELD_LABELS[field] || field;
    const limits = AUTONOMY_LIMITS[field];
    if (parsed === null) {
      return { ok: false, code: 'invalid_autonomy', field, error: `${label}请填写整数` };
    }
    if (parsed < limits.min || parsed > limits.max) {
      return {
        ok: false,
        code: 'invalid_autonomy',
        field,
        error: `${label}需在 ${limits.min}–${limits.max}${limits.unit} 之间`,
      };
    }
    cleaned[field] = parsed;
    next[field] = parsed;
  }

  if (next.idle_max_minutes < next.idle_first_minutes) {
    const field = Object.hasOwn(partial, 'idle_max_minutes') ? 'idle_max_minutes' : 'idle_first_minutes';
    return {
      ok: false,
      code: 'invalid_autonomy',
      field,
      error: `加倍上限（${next.idle_max_minutes} 分钟）不能小于首次等待时间（${next.idle_first_minutes} 分钟）`,
    };
  }

  return { ok: true, cleaned, next };
}

/**
 * 校验单个名字（人类或成员）：
 * - 留空或 null 表示恢复默认；
 * - 去掉首尾空格后 1–20 字，不能含 @；
 * - 所有成员（含人类与 AI 成员）之间不能重名（不分大小写）。
 */
export function validateMemberName(rawName, { targetId, members = [], defaultName = '' }) {
  const isReset = rawName === null || String(rawName ?? '').trim() === '';
  const trimmed = isReset ? '' : String(rawName).trim();
  const effectiveName = isReset ? String(defaultName || '').trim() : trimmed;

  if (!isReset) {
    if (trimmed.includes('@')) {
      return {
        ok: false,
        code: 'invalid_name',
        field: targetId,
        error: '名字里不能包含 @（@ 用于群里点名）',
      };
    }
    const len = [...trimmed].length;
    if (len < 1 || len > 20) {
      return {
        ok: false,
        code: 'invalid_name',
        field: targetId,
        error: '名字长度需在 1–20 个字之间',
      };
    }
  }

  if (effectiveName) {
    const lower = effectiveName.toLowerCase();
    const conflict = (members || []).find(
      (m) => m.member_id !== targetId && String(m.display_name || '').trim().toLowerCase() === lower,
    );
    if (conflict) {
      return {
        ok: false,
        code: 'duplicate_name',
        field: targetId,
        error: isReset
          ? `默认名「${effectiveName}」正被其他成员使用（不分大小写），请先改掉对方名字或换一个称呼`
          : `不能和「${conflict.display_name}」重名（不分大小写），请换一个称呼`,
      };
    }
  }

  return {
    ok: true,
    value: isReset ? null : trimmed,
    effectiveName,
    isReset,
  };
}

/**
 * 把后端 PATCH /controls 返回的错误码（invalid_autonomy / invalid_name / duplicate_name）说成人话。
 */
export function friendlySettingsError(data, status) {
  const code = data?.error || data?.code || '';
  const rawField = String(data?.field || data?.member_id || '').trim();
  const shortField = rawField.replace(/^autonomy\./, '').replace(/^names\./, '');
  const fieldLabel = AUTONOMY_FIELD_LABELS[shortField] || '';

  if (code === 'invalid_autonomy') {
    if (shortField === 'idle_max_minutes') {
      return '加倍上限不能小于首次等待时间，且最大为 1440 分钟';
    }
    if (shortField === 'budget_mode') {
      return '预算方式只能在「按时间进度给预算」和「只看上限」之间选一个';
    }
    if (fieldLabel && AUTONOMY_LIMITS[shortField]) {
      const lim = AUTONOMY_LIMITS[shortField];
      return `${fieldLabel}超出允许范围（需为 ${lim.min}–${lim.max}${lim.unit} 的整数）`;
    }
    return data?.detail || data?.message || '主动发言参数不在允许范围内，请检查后重试';
  }

  if (code === 'invalid_name') {
    return '名字需为 1–20 个字，去掉首尾空格后不能为空，且不能包含 @';
  }

  if (code === 'duplicate_name') {
    return '这个名字和群里另一位成员重名了（不分大小写），请换一个称呼';
  }

  if (code === 'invalid_quiet_hours') {
    return '休息时段格式不对，请选好不相同的开始和结束时间';
  }

  if (typeof data?.message === 'string' && data.message.trim()) {
    return data.message.trim();
  }

  return status ? `保存设置失败（服务返回 ${status}），请稍后重试` : '保存设置失败，请稍后重试';
}
