import { optionalConfigStrict } from './profile.mjs';

export const SESSION_TITLE_TIME_ZONE = 'Asia/Shanghai';
export const SESSION_TITLE_PREFIX_ENV = 'CINDY_SESSION_TITLE_PREFIX';
// Printable marker (Chinese included) placed before `#N-`, e.g. `修CindyPR` -> `修CindyPR#17365-任务丨1218`.
const SESSION_TITLE_PREFIX_PATTERN = /^[^\s#丨:]{1,16}$/u;
const SESSION_TITLE_SHAPE = /^(?:[^\s#丨:]{1,16})?#(\d+)-(.+)丨(\d{4})$/u;
const CINDY_REPO = 'makecindy/cindy';
const MAX_TASK_LENGTH = 20;
const han = /\p{Script=Han}/u;

/** Title prefix configured for this watcher; `''` (the default) keeps the historical `#N-task丨MMDD` form. */
export function sessionTitlePrefix(env = process.env) {
  const value = optionalConfigStrict('sessionTitlePrefix', { envVar: SESSION_TITLE_PREFIX_ENV, env, fallback: '' });
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') {
    throw new Error(`会话标题前缀无效：${SESSION_TITLE_PREFIX_ENV} 须为 1–16 位且不含空白、#、丨、冒号；留空表示不加前缀`);
  }
  const normalized = value.endsWith('#') ? value.slice(0, -1) : value;
  if (!SESSION_TITLE_PREFIX_PATTERN.test(normalized)) {
    throw new Error(`会话标题前缀无效：${SESSION_TITLE_PREFIX_ENV} 须为 1–16 位且不含空白、#、丨、冒号；留空表示不加前缀`);
  }
  return normalized;
}

export function sessionDate(createdAt) {
  if (typeof createdAt === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(createdAt)) {
    const date = new Date(`${createdAt}T00:00:00Z`);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== createdAt) {
      throw new Error('session creation date is invalid');
    }
    return createdAt;
  }
  if (!(createdAt instanceof Date) && typeof createdAt !== 'number'
      && !(typeof createdAt === 'string' && /T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(createdAt))) {
    throw new Error('session creation timestamp with timezone is required');
  }
  const date = new Date(createdAt);
  if (!Number.isFinite(date.getTime())) throw new Error('session creation date is invalid');
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: SESSION_TITLE_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const value = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${value.year}-${value.month}-${value.day}`;
}

export function shortTaskName({ task } = {}) {
  // Unwrap a stored session title (`修CindyPR#123-任务丨1218`) so the prefix's Han characters never duplicate
  // across replacement sessions (same root cause as cindy-mivo P9).
  const storedTitle = SESSION_TITLE_SHAPE.exec(String(task ?? '').trim());
  if (storedTitle) task = storedTitle[2];
  const text = String(task ?? '').normalize('NFKC')
    .replace(/^(?:feat|fix|chore|docs|test|refactor|perf|build|ci)(?:\([^)]*\))?!?:\s*/i, '')
    .replace(/(?:\bPR\s*#?\s*|#)\d+\b/gi, '');
  const chinese = (text.match(/\p{Script=Han}+/gu) ?? []).join('').replace(/丨/g, '');
  if (chinese.length >= 2) return Array.from(chinese).slice(0, MAX_TASK_LENGTH).join('');
  const source = String(task ?? '').toLowerCase();
  if (/changelog|release.notes/.test(source)) return '更新日志修复';
  if (/preflight|dco|verify/.test(source)) return '预检反馈修复';
  if (/^docs\b|documentation/.test(source)) return '文档反馈修复';
  if (/^test\b|regression/.test(source)) return '测试反馈修复';
  return '审查反馈修复';
}

export function repairSessionTitle({ task, prNumber, createdAt, repo = CINDY_REPO, prefix = sessionTitlePrefix() } = {}) {
  if (!Number.isInteger(prNumber) || prNumber < 1) throw new Error('session title requires a PR number');
  const date = sessionDate(createdAt);
  const taskName = shortTaskName({ task, prNumber, repo });
  return `${prefix}#${prNumber}-${taskName}丨${date.slice(5).replace('-', '')}`;
}

export function planSessionTitle({ pr, existing = {}, createdAt, repo, prefix = sessionTitlePrefix() } = {}) {
  if (!pr || typeof pr !== 'object') throw new Error('PR metadata is required');
  const nodeId = pr.id ?? pr.nodeId;
  if (existing.nodeId && existing.nodeId !== nodeId) throw new Error('session mapping drifted');
  const titleDate = sessionDate(existing.titleDate ?? existing.sessionCreatedAt ?? createdAt);
  const mmdd = titleDate.slice(5).replace('-', '');
  const parsed = typeof existing.title === 'string' ? SESSION_TITLE_SHAPE.exec(existing.title) : null;
  if (parsed && Number(parsed[1]) === Number(pr.number) && parsed[3] === mmdd) {
    const taskName = parsed[2];
    if (han.test(taskName) && Array.from(taskName).length <= MAX_TASK_LENGTH
        && !/[丨\r\n:#]/u.test(taskName) && !/\bPR\s*\d+/i.test(taskName)) {
      return { title: existing.title, titleDate, taskName };
    }
  }
  const taskName = shortTaskName({ task: pr.title, prNumber: pr.number, repo });
  return { title: repairSessionTitle({ task: pr.title, prNumber: pr.number, createdAt: titleDate, repo, prefix }), titleDate, taskName };
}

export function newSessionTitle({ pr, existing = {}, createdAt, repo, prefix = sessionTitlePrefix() } = {}) {
  if (!pr || typeof pr !== 'object') throw new Error('PR metadata is required');
  const titleDate = sessionDate(existing.titleDate ?? existing.sessionCreatedAt ?? createdAt);
  const taskName = shortTaskName({ task: pr.title, prNumber: pr.number, repo });
  return {
    title: repairSessionTitle({ task: pr.title, prNumber: pr.number, createdAt: titleDate, repo, prefix }),
    titleDate,
    taskName,
  };
}
