import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { _resetProfileCacheForTests } from './bin/profile.mjs';
import { configuredLogin, configuredUserId } from './bin/cindy-identity.mjs';
import { newSessionTitle, planSessionTitle, repairSessionTitle, sessionTitlePrefix, shortTaskName } from './bin/session-title.mjs';
import { configuredTrustedReviewers, feedbackRepairPolicy, isMainCiHealerNotice, isTriageThread } from './bin/cindy-feedback-policy.mjs';
import { applyCiTriage, triageText } from './bin/cindy-ci-triage.mjs';
import { formatNoticeText, noticeId, pendingEvents } from './bin/notify.mjs';
import { assertDisputesAdjudicated, keelEnabled, prepare, verifyKeelRun, workerModelGroup } from './bin/cindy-repair.mjs';
import {
  currentKeelVersion,
  dispatchParams,
  draftCiToReadyEnabled,
  feedbackItems,
  hasDraftHoldComment,
  isDesignUiPath,
  isWipTitle,
  keelRules,
  processPr,
  reopenKeelBlocked,
  rulesVersion,
  scanOnce,
  validatePrDesignBasisForReady,
  validatePrTitleForReady,
  workerRule,
} from './bin/cindy-watcher.mjs';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const NOW = '2026-12-18T12:00:00.000Z';
const ROUTE_ID = 'a6bc00e3-8632-4d3e-a8f4-2162bb8864f2';

function makeHome(t, profile = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-aj-flow-'));
  t.after(() => { fs.rmSync(home, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(home, 'config'), { recursive: true });
  fs.mkdirSync(path.join(home, 'state', 'prs'), { recursive: true });
  fs.mkdirSync(path.join(home, 'state', 'tasks'), { recursive: true });
  fs.mkdirSync(path.join(home, 'state', 'results'), { recursive: true });
  fs.writeFileSync(path.join(home, 'config', 'profile.json'), JSON.stringify(profile, null, 2));
  return home;
}

function withEnv(t, overrides, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = Object.hasOwn(process.env, k) ? process.env[k] : undefined;
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  _resetProfileCacheForTests();
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    _resetProfileCacheForTests();
  }
}

function runGen(gen) {
  let step = gen.next();
  while (!step.done) {
    const val = typeof step.value === 'function' ? step.value() : step.value;
    step = gen.next(val);
  }
  return step.value;
}

test('identity & session-title read aj0928, UID 75472181, and 修CindyPR prefix from profile.json (with P9 unwrap)', (t) => {
  const home = makeHome(t, { ghLogin: 'aj0928', ghUserId: 75472181, sessionTitlePrefix: '修CindyPR' });
  withEnv(t, { CINDY_WATCHER_HOME: home, VIGIL_GH_LOGIN: undefined, VIGIL_GH_USER_ID: undefined, CINDY_SESSION_TITLE_PREFIX: undefined }, () => {
    assert.equal(configuredLogin(), 'aj0928');
    assert.equal(configuredUserId(), 75472181);
    assert.equal(sessionTitlePrefix(), '修CindyPR');
    const first = repairSessionTitle({ task: 'feat(desktop): 伙伴头像换成动态头像', prNumber: 17365, createdAt: NOW });
    assert.equal(first, '修CindyPR#17365-伙伴头像换成动态头像丨1218');
    // P9: feeding a stored prefixed title back must not duplicate `修` or `丨`.
    assert.equal(shortTaskName({ task: first }), '伙伴头像换成动态头像');
    const replacement = newSessionTitle({ pr: { id: 'PR_1', number: 17365, title: first }, existing: { titleDate: '2026-12-18' }, createdAt: NOW });
    assert.equal(replacement.title, '修CindyPR#17365-伙伴头像换成动态头像丨1218');
    const kept = planSessionTitle({ pr: { id: 'PR_1', number: 17365, title: 'feat(desktop): 新标题' }, existing: { nodeId: 'PR_1', title: first, titleDate: '2026-12-18' }, createdAt: NOW });
    assert.equal(kept.title, first);
  });
  // Prefix ending with '#' is normalized cleanly so `修CindyPR#` does not produce `##`.
  withEnv(t, { CINDY_WATCHER_HOME: home, CINDY_SESSION_TITLE_PREFIX: '修CindyPR#' }, () => {
    assert.equal(sessionTitlePrefix(), '修CindyPR');
    assert.match(repairSessionTitle({ task: 'fix(host): 修复连接', prNumber: 42, createdAt: NOW }), /^修CindyPR#42-修复连接丨/);
  });
});

test('no-Keel mode (keelEnabled=false) & 写手巡检 smart route contract', (t) => {
  const home = makeHome(t, {
    keelEnabled: false,
    workerModelGroup: ROUTE_ID,
    ghLogin: 'aj0928',
    ghUserId: 75472181,
    sessionTitlePrefix: '修CindyPR',
  });
  withEnv(t, {
    CINDY_WATCHER_HOME: home,
    CINDY_KEEL_LEDGER_ROOT: undefined,
    CINDY_KEEL_ENABLED: undefined,
    CINDY_WORKER_MODEL_GROUP: undefined,
  }, () => {
    assert.equal(keelEnabled(), false);
    assert.equal(currentKeelVersion(), 0);
    assert.equal(workerModelGroup(), ROUTE_ID);
    const rules = keelRules({ dispatchId: 'live-1-x', canChangeCode: true, version: 0 }).join('\n');
    assert.match(rules, /REPAIR_FLOW/);
    assert.match(rules, /finalize 不带 --keel-run/);
    assert.doesNotMatch(rules, /pstack_decide\(/);

    const wr = workerRule();
    assert.ok(wr.includes(`model_group="${ROUTE_ID}"`));
    assert.match(wr, /effort="high"/);
    assert.match(wr, /顾问禁止 max\/ultra/);

    const prompt = dispatchParams({
      pr: { id: 'PR_1', number: 99, headRefOid: HEAD, title: 'fix(desktop): 修复弹窗', isDraft: true },
      mapping: { title: '修CindyPR#99-修复弹窗丨1218' },
      fresh: [{ key: 'ci:verify', source: 'ci', nativeId: 'verify', revision: 'r1', sha: HEAD, body: 'verify failed' }],
      now: NOW,
      taskPath: path.join(home, 'state', 'tasks', 'live-99-t.json'),
      home,
    }).message;
    assert.match(prompt, /REPAIR_FLOW/);
    assert.doesNotMatch(prompt, /--keel-run <Keel run_id>/);
    assert.ok(prompt.includes(`model_group="${ROUTE_ID}"`));
    assert.match(prompt, /Draft CI-to-Ready/);

    // verifyKeelRun passes with no ledger root and no runId when task.keelFlow === false.
    assert.deepEqual(
      verifyKeelRun({ task: { dispatchId: 'live-99-t', keelFlow: false, createdAt: NOW }, runId: undefined, root: null, validatedHead: HEAD }),
      { status: 'disabled' },
    );

    // ADJUDICATE_REQUIRED names the configured smart route.
    assert.throws(
      () => assertDisputesAdjudicated({
        scs: [{ id: 'SC-1', status: 'no-change', feedbackKeys: ['review:r1'], evidence: ['disagree'] }],
        workers: [],
        task: {
          headRefOid: HEAD,
          feedback: [{ key: 'review:r1', source: 'review', sha: HEAD, body: '- P1（阻断）：坏了', user: { login: 'MagicLizi', type: 'User' } }],
        },
      }),
      new RegExp(`model_group="${ROUTE_ID}"`),
    );

    // reopenKeelBlocked reopens an old keelFlow=true blocked task even when no keelLedgerRoot exists.
    const oldTaskPath = path.join(home, 'state', 'tasks', 'live-99-old.json');
    fs.writeFileSync(oldTaskPath, JSON.stringify({
      dispatchId: 'live-99-old', nodeId: 'PR_99', keelFlow: true, keelFlowVersion: 3,
      feedback: [{ key: 'ci:verify' }],
    }));
    const reopened = reopenKeelBlocked({
      previous: {
        nodeId: 'PR_99', number: 99, eligibility: 'blocked', repairRounds: 1,
        feedbackCursor: { 'ci:verify': 'stamp-1' },
        activeTask: { dispatchId: 'live-99-old', status: 'blocked', reason: 'keel-unavailable: missing' },
      },
      paths: { home, stateDir: path.join(home, 'state') },
      now: NOW,
      keelRoot: null,
    });
    assert.equal(reopened.eligibility, 'active');
    assert.equal(reopened.feedbackCursor['ci:verify'], undefined);
  });
});

test('MagicLizi (CONTRIBUTOR) trusted review source & maosiwen119 main-ci-healer status notice', (t) => {
  // MagicLizi P1 review with Chinese full-width parenthesis
  const p1 = feedbackRepairPolicy({
    source: 'review',
    reviewState: 'CHANGES_REQUESTED',
    sha: HEAD,
    authorAssociation: 'CONTRIBUTOR',
    user: { __typename: 'User', login: 'MagicLizi' },
    body: '## Findings\n- P1（阻断）：`apps/desktop/src/main/x.ts:48` 新增逻辑未抽到 Core',
  }, { headSha: HEAD });
  assert.equal(p1.action, 'code-fix');
  assert.equal(p1.canChangeCode, true);
  assert.deepEqual(p1.severities, ['P1']);

  // MagicLizi clean APPROVED review ("无 P0/P1") -> ignore-infra
  const approved = feedbackRepairPolicy({
    source: 'review',
    reviewState: 'APPROVED',
    sha: HEAD,
    authorAssociation: 'CONTRIBUTOR',
    user: { __typename: 'User', login: 'MagicLizi' },
    body: '## Findings\n无 P0/P1。未发现崩溃、数据丢失或规范硬伤。',
  }, { headSha: HEAD });
  assert.equal(approved.action, 'ignore-infra');
  assert.equal(approved.reason, 'review-approved-clean');

  // MagicLizi format gate review -> needs-triage (canChangeCode=false, opens session to fix PR metadata)
  const formatGate = feedbackRepairPolicy({
    source: 'review',
    reviewState: 'CHANGES_REQUESTED',
    sha: HEAD,
    authorAssociation: 'CONTRIBUTOR',
    user: { __typename: 'User', login: 'MagicLizi' },
    body: '## PR 格式门禁未通过\n\n- Description 缺段落\n\n<!-- review-pr:gate-review kind=format head=' + HEAD + ' -->',
  }, { headSha: HEAD });
  assert.equal(formatGate.action, 'needs-triage');
  assert.equal(formatGate.canChangeCode, false);
  assert.equal(formatGate.reason, 'format-gate-review');

  // MagicLizi inline review thread (ungraded -> review-thread-triage, P3 -> reply-only)
  const magicThread = {
    source: 'thread',
    threadId: 'PRRT_magic_1',
    sha: HEAD,
    authorAssociation: 'CONTRIBUTOR',
    user: { __typename: 'User', login: 'MagicLizi' },
    body: '这里建议确认空值处理。',
  };
  assert.equal(isTriageThread(magicThread), true);
  assert.equal(feedbackRepairPolicy(magicThread, { headSha: HEAD }).action, 'code-fix');
  const magicP3Thread = { ...magicThread, body: '- P3（建议）：变量名可更语义化' };
  assert.equal(feedbackRepairPolicy(magicP3Thread, { headSha: HEAD }).action, 'reply-only');

  // Configurable trustedReviewers override
  const customEnv = { CINDY_TRUSTED_REVIEWERS: 'CustomReviewerBot' };
  assert.equal(configuredTrustedReviewers(customEnv).has('customreviewerbot'), true);
  assert.equal(configuredTrustedReviewers(customEnv).has('magiclizi'), false);

  // maosiwen119 with <!-- main-ci-healer: ... --> -> ignore-infra
  const healerComment = {
    source: 'comment',
    sha: HEAD,
    authorAssociation: 'COLLABORATOR',
    user: { __typename: 'User', login: 'maosiwen119' },
    body: '<!-- main-ci-healer:resolved incident=l3-49851185827 fix=#21183 head=' + HEAD + ' mode=updated -->\n@aj0928 你好，主干公共 CI 故障已修复。',
  };
  assert.equal(isMainCiHealerNotice(healerComment), true);
  const healerPolicy = feedbackRepairPolicy(healerComment, { headSha: HEAD });
  assert.equal(healerPolicy.action, 'ignore-infra');
  assert.equal(healerPolicy.reason, 'main-ci-healer-notice');

  // maosiwen119 normal inline review thread WITHOUT main-ci-healer marker stays actionable
  const normalHuman = {
    source: 'thread',
    threadId: 'PRRT_human_1',
    sha: HEAD,
    authorAssociation: 'COLLABORATOR',
    user: { __typename: 'User', login: 'maosiwen119' },
    body: '这里边界条件有问题，请修一下。',
  };
  assert.equal(isMainCiHealerNotice(normalHuman), false);
  assert.equal(feedbackRepairPolicy(normalHuman, { headSha: HEAD }).action, 'code-fix');
});

test('cindy-ci-triage covers latest makecindy/cindy ci.yml jobs (8 shards, Host regressions, verify-checks, pr-design-basis)', () => {
  const ts = Date.parse(NOW);
  const mkCheck = (id, name, conclusion = 'failure', slug = 'github-actions') => ({
    id, name, status: 'completed', conclusion, started_at: NOW, completed_at: NOW,
    app: { id: slug === 'github-actions' ? 15368 : 1861, slug },
    details_url: `https://github.com/makecindy/cindy/actions/runs/99/job/${id}`,
  });
  const mkRule = (c) => ({
    context: c.name, appId: c.app.id, status: 'failed', reason: 'required-check-failed',
    evidence: { kind: 'check', id: c.id, sha: HEAD, runId: 99, attempt: 1, url: c.details_url },
  });

  const verify = mkCheck(100, 'verify');
  const shard8 = mkCheck(101, 'Linux desktop unit tests (5/8)');
  const hostReg = mkCheck(102, 'Host regressions (ubuntu-latest, 3/6)');
  const guards = mkCheck(103, 'Source-contract guards');
  const verifyChecks = mkCheck(104, 'verify-checks');
  const jobsById = new Map([
    ['104', { id: 104, steps: [{ name: 'Check engineering architecture and security guards', conclusion: 'failure' }] }],
  ]);

  const triaged = applyCiTriage(
    { status: 'failed', headSha: HEAD, required: [mkRule(verify)] },
    { checks: [verify, shard8, hostReg, guards, verifyChecks], jobsById, now: ts },
  );
  const byName = new Map(triaged.required[0].triage.children.map((c) => [c.name, c]));
  assert.match(byName.get('Linux desktop unit tests (5/8)').command, /XDT_UNIT_TEST_SHARD=5\/8/);
  assert.match(byName.get('Host regressions (ubuntu-latest, 3/6)').command, /@cindy\/host test:shard 3\/6/);
  assert.equal(byName.get('Source-contract guards').command, 'pnpm test:guard');
  assert.equal(byName.get('verify-checks').command, 'pnpm check:engineering-guards');

  const winAgg = mkCheck(200, 'Windows unit tests');
  const winShard8 = mkCheck(201, 'Windows desktop unit tests (7/8)');
  const winMobile = mkCheck(202, 'Windows mobile unit tests (1/2)');
  const winTriaged = applyCiTriage(
    { status: 'failed', headSha: HEAD, required: [mkRule(winAgg)] },
    { checks: [winAgg, winShard8, winMobile], jobsById: new Map(), now: ts },
  );
  const winNames = winTriaged.required[0].triage.children.map((c) => c.name);
  assert.deepEqual(winNames, ['Windows desktop unit tests (7/8)', 'Windows mobile unit tests (1/2)']);

  const designBasis = mkCheck(300, 'check:pr-design-basis');
  const designTriaged = applyCiTriage(
    { status: 'failed', headSha: HEAD, required: [mkRule(designBasis)] },
    { checks: [designBasis], jobsById: new Map(), now: ts },
  );
  assert.equal(designTriaged.required[0].triage.kind, 'format');
  assert.match(triageText(designTriaged.required[0].triage), /引用的设计规范/);
});

test('Draft title & pr-design-basis gate validators match makecindy/cindy contract', () => {
  assert.equal(validatePrTitleForReady('feat(desktop): 新增设置项').ok, true);
  assert.equal(validatePrTitleForReady('fix: 修复边界条件').ok, true);
  assert.equal(validatePrTitleForReady('[WIP] feat(desktop): 草稿').ok, false);
  assert.equal(validatePrTitleForReady('随便写的标题').ok, false);

  assert.equal(isDesignUiPath('apps/desktop/src/renderer/App.tsx'), true);
  assert.equal(isDesignUiPath('apps/desktop/src/main/index.ts'), false);
  assert.equal(isDesignUiPath('apps/mobile/src/components/Foo.tsx'), true);

  // Non-UI change passes without design basis field
  assert.equal(validatePrDesignBasisForReady('## 这次改了什么\n只改主进程', ['apps/desktop/src/main/foo.ts']).ok, true);
  // UI change missing field fails
  assert.equal(validatePrDesignBasisForReady('## 这次改了什么\n改按钮', ['apps/desktop/src/renderer/Btn.tsx']).ok, false);
  // UI change with valid doc citation passes
  assert.equal(
    validatePrDesignBasisForReady('- 引用的设计规范：DESIGN.md §间距与栅格', ['apps/desktop/src/renderer/Btn.tsx']).ok,
    true,
  );
  // UI change with exempt reason >= 4 chars passes; bare "不涉及" fails
  assert.equal(
    validatePrDesignBasisForReady('- 引用的设计规范：不涉及', ['apps/desktop/src/renderer/Btn.tsx']).ok,
    false,
  );
  assert.equal(
    validatePrDesignBasisForReady('- 引用的设计规范：不涉及：纯状态重构无视觉变化', ['apps/desktop/src/renderer/Btn.tsx']).ok,
    true,
  );
});

test('Draft CI-to-Ready: repairs failing CI/conflict on Draft, respects [WIP]/draft-hold, gates & auto-promotes idempotently', (t) => {
  const home = makeHome(t, {
    ghLogin: 'aj0928',
    ghUserId: 75472181,
    keelEnabled: false,
    draftCiToReady: true,
    workerModelGroup: ROUTE_ID,
    sessionTitlePrefix: '修CindyPR',
  });
  const paths = { home, stateDir: path.join(home, 'state'), statePath: path.join(home, 'state', 'state.json'), lockPath: path.join(home, 'state', 'lease') };

  withEnv(t, {
    CINDY_WATCHER_HOME: home,
    VIGIL_GH_LOGIN: 'aj0928',
    VIGIL_GH_USER_ID: '75472181',
    CINDY_KEEL_LEDGER_ROOT: undefined,
    CINDY_DRAFT_CI_TO_READY: undefined,
    CINDY_KEEL_ENABLED: undefined,
    CINDY_WORKER_MODEL_GROUP: undefined,
  }, () => {
    assert.equal(draftCiToReadyEnabled(), true);
    assert.equal(isWipTitle('[WIP] feat(desktop): 未完成'), true);
    assert.equal(hasDraftHoldComment([{ author: { login: 'aj0928' }, body: '/cindy-watch draft-hold' }], 'aj0928'), true);
    assert.equal(hasDraftHoldComment([
      { author: { login: 'aj0928' }, body: '/cindy-watch draft-hold' },
      { author: { login: 'aj0928' }, body: '/cindy-watch draft-auto' },
    ], 'aj0928'), false);

    const basePr = {
      id: 'PR_draft_1', number: 22200, headRefOid: HEAD, baseRefOid: BASE,
      headRefName: 'feat/test-draft', title: 'feat(desktop): 草稿自动转正', isDraft: true,
      url: 'https://github.com/makecindy/cindy/pull/22200', state: 'OPEN',
      author: { login: 'aj0928' }, isCrossRepository: true,
      headRepository: { name: 'cindy', owner: { login: 'aj0928' } },
      headRepositoryOwner: { login: 'aj0928' }, releaseEpoch: 'epoch-1',
    };

    // 1) [WIP] title is held untouched
    {
      const state = { version: 2, repo: 'makecindy/cindy', prs: {} };
      const report = [];
      const events = [];
      runGen(processPr({
        pr: { ...basePr, title: '[WIP] feat(desktop): 还在写' }, state, paths, now: NOW, events, report,
        viewer: 'aj0928', dryRun: false, dispatchFn: () => { throw new Error('must not dispatch WIP'); },
        collect: () => { throw new Error('must not collect WIP'); }, ghFn: () => { throw new Error('must not call gh'); },
        remaining: () => 60000, deadline: Date.now() + 60000, clock: Date.now,
      }));
      assert.equal(report[0].dispatch.reason, 'draft-wip-hold');
    }

    // 2) /cindy-watch draft-hold comment is held untouched
    {
      const state = { version: 2, repo: 'makecindy/cindy', prs: {} };
      const report = [];
      const events = [];
      runGen(processPr({
        pr: basePr, state, paths, now: NOW, events, report,
        viewer: 'aj0928', dryRun: false, dispatchFn: () => { throw new Error('must not dispatch draft-hold'); },
        collect: () => ({
          pr: basePr, checks: [], requiredChecks: [], reviews: [], threads: [], labels: [],
          comments: [{ author: { login: 'aj0928' }, body: '/cindy-watch draft-hold' }],
          mergeable: 'MERGEABLE', ci: { status: 'green', required: [] }, policy: { status: 'verified', required: [{ context: 'verify' }] },
          admissionVerified: false, mergeReady: false,
        }),
        ghFn: () => { throw new Error('must not call gh on draft-hold'); },
        remaining: () => 60000, deadline: Date.now() + 60000, clock: Date.now,
      }));
      assert.equal(report[0].dispatch.reason, 'draft-hold');
    }

    // 3) Failing required CI on Draft dispatches repair session (draftMode=true, keelFlow=false, ignores review comments)
    {
      const state = { version: 2, repo: 'makecindy/cindy', prs: {} };
      const report = [];
      const events = [];
      const dispatched = [];
      runGen(processPr({
        pr: basePr, state, paths, now: NOW, events, report,
        viewer: 'aj0928', dryRun: false,
        dispatchFn: (params) => { dispatched.push(params); return { target_session_id: 'sess-draft-1', wake_kind: 'created' }; },
        ownershipSnapshot: function* () { return { pr: basePr }; },
        collect: () => ({
          pr: basePr, checks: [], requiredChecks: [{ name: 'verify' }], labels: [], comments: [], threads: [],
          reviews: [{ id: 'R1', state: 'CHANGES_REQUESTED', author: { login: 'MagicLizi', __typename: 'User' }, authorAssociation: 'CONTRIBUTOR', body: '- P1：不应在 Draft 阶段派发' }],
          mergeable: 'MERGEABLE',
          ci: { status: 'failed', required: [{ context: 'verify', appId: 15368, status: 'failed', reason: 'required-check-failed', evidence: { sha: HEAD, id: 1, runId: 10, attempt: 1 } }] },
          policy: { status: 'verified', required: [{ context: 'verify', appId: 15368 }] },
          admissionVerified: false, mergeReady: false,
        }),
        ghFn: () => { throw new Error('unexpected gh'); },
        remaining: () => 60000, deadline: Date.now() + 60000, clock: Date.now,
      }));
      assert.equal(dispatched.length, 1);
      assert.match(dispatched[0].title, /^修CindyPR#22200-/);
      assert.match(dispatched[0].message, /Draft CI-to-Ready/);
      assert.doesNotMatch(dispatched[0].message, /不应在 Draft 阶段派发/);
      const taskFiles = fs.readdirSync(path.join(home, 'state', 'tasks'));
      const taskDoc = JSON.parse(fs.readFileSync(path.join(home, 'state', 'tasks', taskFiles[0]), 'utf8'));
      assert.equal(taskDoc.draftMode, true);
      assert.equal(taskDoc.keelFlow, false);
      assert.equal(taskDoc.feedback.length, 1);
      assert.equal(taskDoc.feedback[0].source, 'ci');
    }

    // 4) Green CI + MERGEABLE + missing pr-design-basis on UI file -> blocked from Ready + notice queued
    {
      const state = { version: 2, repo: 'makecindy/cindy', prs: {} };
      const report = [];
      const events = [];
      const ghCalls = [];
      runGen(processPr({
        pr: basePr, state, paths, now: NOW, events, report,
        viewer: 'aj0928', dryRun: false,
        dispatchFn: () => { throw new Error('must not dispatch when green'); },
        collect: () => ({
          pr: basePr, checks: [], requiredChecks: [{ name: 'verify' }], labels: [], comments: [], reviews: [], threads: [],
          mergeable: 'MERGEABLE',
          ci: { status: 'green', required: [{ context: 'verify', status: 'green' }] },
          policy: { status: 'verified', required: [{ context: 'verify' }] },
          admissionVerified: false, mergeReady: false,
        }),
        ghFn: (args) => {
          ghCalls.push(args);
          if (args[0] === 'pr' && args[1] === 'view') {
            return JSON.stringify({ title: basePr.title, body: '## 这次改了什么\n改了按钮', isDraft: true, headRefOid: HEAD });
          }
          if (args[0] === 'api' && args[1].includes('/files')) {
            return JSON.stringify([[{ filename: 'apps/desktop/src/renderer/Button.tsx' }]]);
          }
          throw new Error(`unexpected gh: ${args.join(' ')}`);
        },
        remaining: () => 60000, deadline: Date.now() + 60000, clock: Date.now,
      }));
      assert.equal(report[0].dispatch.reason, 'draft-ready-gate-failed');
      assert.equal(ghCalls.some((a) => a[0] === 'pr' && a[1] === 'ready'), false);
      const notices = pendingEvents(home);
      assert.ok(notices.some((e) => e.kind === 'draft-ready-blocked' && e.number === 22200));
      assert.match(formatNoticeText(notices), /引用的设计规范/);
    }

    // 5) Green CI + MERGEABLE + valid title & design basis -> executes `gh pr ready 22200 -R makecindy/cindy` + idempotent notice
    {
      const state = { version: 2, repo: 'makecindy/cindy', prs: {} };
      const report = [];
      const events = [];
      const ghCalls = [];
      const runPromote = () => runGen(processPr({
        pr: basePr, previous: state.prs[basePr.id], state, paths, now: NOW, events, report,
        viewer: 'aj0928', dryRun: false,
        dispatchFn: () => { throw new Error('must not dispatch when promoting'); },
        collect: () => ({
          pr: basePr, checks: [], requiredChecks: [{ name: 'verify' }], labels: [], comments: [], reviews: [], threads: [],
          mergeable: 'MERGEABLE',
          ci: { status: 'green', required: [{ context: 'verify', status: 'green' }] },
          policy: { status: 'verified', required: [{ context: 'verify' }] },
          admissionVerified: false, mergeReady: false,
        }),
        ghFn: (args) => {
          ghCalls.push(args);
          if (args[0] === 'pr' && args[1] === 'view') {
            return JSON.stringify({ title: basePr.title, body: '- 引用的设计规范：DESIGN.md §间距与栅格', isDraft: true, headRefOid: HEAD });
          }
          if (args[0] === 'api' && args[1].includes('/files')) {
            return JSON.stringify([[{ filename: 'apps/desktop/src/renderer/Button.tsx' }]]);
          }
          if (args[0] === 'pr' && args[1] === 'ready') return '';
          throw new Error(`unexpected gh: ${args.join(' ')}`);
        },
        remaining: () => 60000, deadline: Date.now() + 60000, clock: Date.now,
      }));
      runPromote();
      assert.equal(report[0].dispatch.reason, 'draft-auto-ready');
      assert.deepEqual(ghCalls.filter((a) => a[0] === 'pr' && a[1] === 'ready'), [['pr', 'ready', '22200', '-R', 'makecindy/cindy']]);
      const readyNotices = pendingEvents(home).filter((e) => e.kind === 'draft-auto-ready');
      assert.equal(readyNotices.length, 1);
      assert.equal(noticeId(readyNotices[0]), `draft-auto-ready:22200:${HEAD}`);
      assert.match(formatNoticeText(readyNotices), /自动从 Draft 转为 Ready/);

      // Second pass on same HEAD is idempotent (no duplicate `gh pr ready` call)
      runPromote();
      assert.equal(ghCalls.filter((a) => a[0] === 'pr' && a[1] === 'ready').length, 1);
    }
  });
});

test('cindy-repair.mjs rejects non-draft task on Draft PR, allows draftMode=true task on Draft PR', (t) => {
  const home = makeHome(t, { ghLogin: 'aj0928', ghUserId: 75472181, keelEnabled: false });
  const nodeId = 'PR_draft_repair';
  fs.writeFileSync(path.join(home, 'state', 'prs', `${nodeId}.json`), JSON.stringify({
    nodeId, number: 22201, sessionId: 'sess-1', activeTask: { dispatchId: 'live-22201-1', sessionId: 'sess-1', status: 'accepted' },
  }));
  const nonDraftTaskPath = path.join(home, 'state', 'tasks', 'live-22201-1.json');
  fs.writeFileSync(nonDraftTaskPath, JSON.stringify({
    dispatchId: 'live-22201-1', nodeId, number: 22201, repo: 'makecindy/cindy',
    headRepo: 'aj0928/cindy', headRefOid: HEAD, headRefName: 'fix/x', keelFlow: false, feedback: [],
  }));

  const draftViewGh = (_bin, args) => {
    if (args[0] === 'pr' && args[1] === 'view') {
      return JSON.stringify({ state: 'OPEN', isDraft: true, headRefOid: HEAD, headRefName: 'fix/x', baseRefOid: BASE });
    }
    throw new Error(`unexpected gh: ${args.join(' ')}`);
  };

  // Non-draft task must still be refused on a Draft PR
  assert.throws(
    () => prepare({ home, taskPath: nonDraftTaskPath, ghFn: draftViewGh, viewer: 'aj0928', keelRoot: null }),
    /PR must be OPEN and non-draft/,
  );

  // draftMode=true task passes ghPr draft check (reaches cloneWorktree instead of failing draft gate)
  const draftTaskPath = path.join(home, 'state', 'tasks', 'live-22201-2.json');
  fs.writeFileSync(path.join(home, 'state', 'prs', `${nodeId}.json`), JSON.stringify({
    nodeId, number: 22201, sessionId: 'sess-1', activeTask: { dispatchId: 'live-22201-2', sessionId: 'sess-1', status: 'accepted' },
  }));
  fs.writeFileSync(draftTaskPath, JSON.stringify({
    dispatchId: 'live-22201-2', nodeId, number: 22201, repo: 'makecindy/cindy',
    headRepo: 'aj0928/cindy', headRefOid: HEAD, headRefName: 'fix/x', keelFlow: false, draftMode: true, feedback: [],
  }));
  assert.throws(
    () => prepare({
      home, taskPath: draftTaskPath, ghFn: draftViewGh,
      gitFn: () => { throw new Error('REACHED_GIT_CLONE_ON_DRAFT'); },
      viewer: 'aj0928', keelRoot: null,
    }),
    /REACHED_GIT_CLONE_ON_DRAFT/,
  );
});
