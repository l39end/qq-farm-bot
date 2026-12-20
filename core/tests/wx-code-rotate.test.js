const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createWxCredentialStore } = require('../dist/services/wx-login/credential-store');
const { createWxKickoutRecoveryService } = require('../dist/runtime/wx-kickout-recovery');
const {
    DEFAULT_WX_CODE_ROTATE,
    normalizeWxCodeRotate,
    resolveRotateDelayMs,
} = require('../dist/services/wx-login/code-rotate-config');
const { DEFAULT_WX_KICKOUT_RELOGIN } = require('../dist/services/wx-login/reconnect-config');

const NOW = 1_730_000_000_000;
const MINUTE = 60_000;

function fakeScheduler(nowRef) {
    const tasks = new Map();
    return {
        tasks,
        setTimeoutTask(name, delay, fn) {
            tasks.set(name, { name, delay, fn, nextRunAt: nowRef.value + delay });
            return { name };
        },
        clear(name) {
            return tasks.delete(name);
        },
        has(name) {
            return tasks.has(name);
        },
        getSnapshot() {
            return {
                tasks: [...tasks.values()].map(task => ({
                    name: task.name,
                    delayMs: task.delay,
                    nextRunAt: task.nextRunAt,
                })),
            };
        },
        getDelay(name) {
            return tasks.get(name)?.delay;
        },
        async run(name) {
            const task = tasks.get(name);
            if (!task) return false;
            try {
                await task.fn();
            } finally {
                if (tasks.get(name) === task) tasks.delete(name);
            }
            return true;
        },
    };
}

function createHarness(options = {}) {
    const nowRef = { value: NOW };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-rotate-'));
    const filePath = path.join(dir, 'data', 'wx-credentials.json');
    const credentialStore = createWxCredentialStore({ filePath, now: () => nowRef.value });
    const accounts = [{ id: '1', name: '微信一号', code: 'old-code', platform: 'wx' }];
    const settings = {
        wxKickoutRelogin: { ...DEFAULT_WX_KICKOUT_RELOGIN },
        wxCodeRotate: {
            ...DEFAULT_WX_CODE_ROTATE,
            enabled: options.enabled === true,
            ...(options.rotate || {}),
        },
    };
    const logs = [];
    const issued = [];
    const started = [];
    const restarted = [];
    let running = options.running !== false;
    const scheduler = fakeScheduler(nowRef);
    const store = {
        getAccounts: () => ({ accounts: accounts.map(account => ({ ...account })) }),
        addOrUpdateAccount: patch => {
            const account = accounts.find(item => item.id === String(patch.id));
            if (account) Object.assign(account, patch);
            return { accounts: accounts.map(item => ({ ...item })) };
        },
        getLoginSettings: () => JSON.parse(JSON.stringify(settings)),
    };
    credentialStore.set('1', {
        openid: 'openid-1',
        loginBuffer: 'lb1',
        refreshToken: 'rt1',
        accessToken: 'at1',
        loginType: 'WX',
        provider: options.provider || 'appstore',
        expiresAt: nowRef.value + 7200 * MINUTE,
        expiresIn: 7200,
        observedAt: nowRef.value,
    });
    const service = createWxKickoutRecoveryService({
        store,
        credentialStore,
        scheduler,
        now: () => nowRef.value,
        random: () => 0,
        isAccountRunning: () => running,
        startWorker: account => {
            started.push({ ...account });
            return true;
        },
        restartWorker: account => {
            restarted.push({ ...account });
        },
        issueCode: async (loginBuffer, appId) => {
            issued.push({ loginBuffer, appId });
            return `new-code-${issued.length}`;
        },
        refreshLoginBuffer: async credential => credential,
        log: () => {},
        addAccountLog: (action, msg, accountId, accountName, extra = {}) => {
            logs.push({ action, msg, accountId, accountName, extra });
        },
    });
    return {
        service,
        scheduler,
        store,
        settings,
        accounts,
        credentialStore,
        nowRef,
        logs,
        issued,
        started,
        restarted,
        setRunning: value => { running = value; },
        cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
    };
}

test('定时换码配置：默认关闭、区间归一化、输入反转自动交换', () => {
    const applied = normalizeWxCodeRotate({ enabled: true, minIntervalMinutes: 55, maxIntervalMinutes: 65 });
    assert.deepEqual(applied, { enabled: true, minIntervalMinutes: 55, maxIntervalMinutes: 65 });

    // 65/55 仍应表示 55–65，而不是把上限压成下限。
    const swapped = normalizeWxCodeRotate({ enabled: true, minIntervalMinutes: 65, maxIntervalMinutes: 55 });
    assert.deepEqual(swapped, { enabled: true, minIntervalMinutes: 55, maxIntervalMinutes: 65 });

    const clamped = normalizeWxCodeRotate({ minIntervalMinutes: 1, maxIntervalMinutes: 99999 });
    assert.equal(clamped.minIntervalMinutes, 5);
    assert.equal(clamped.maxIntervalMinutes, 1440);
    assert.equal(clamped.enabled, false);
    assert.deepEqual(normalizeWxCodeRotate(undefined), DEFAULT_WX_CODE_ROTATE);
});

test('定时换码间隔在区间内随机：边界值稳定落在 55 与 65 分钟', () => {
    const cfg = { enabled: true, minIntervalMinutes: 55, maxIntervalMinutes: 65 };
    assert.equal(resolveRotateDelayMs(cfg, () => 0), 55 * MINUTE);
    assert.equal(resolveRotateDelayMs(cfg, () => 0.999999), 65 * MINUTE);
    const mid = resolveRotateDelayMs(cfg, () => 0.5) / MINUTE;
    assert.ok(mid >= 55 && mid <= 65, `mid=${mid}`);
});

test('启用后按随机区间排程，到点换码并重启 Worker，不消耗自动连回预算', async t => {
    const h = createHarness({ enabled: true });
    t.after(h.cleanup);

    h.service.rescheduleAll();
    assert.equal(h.scheduler.has('wx_rotate_1'), true, '应排程定时换码');
    assert.equal(h.scheduler.getDelay('wx_rotate_1'), 55 * MINUTE);

    await h.scheduler.run('wx_rotate_1');

    assert.equal(h.issued.length, 1, '应申请一次新 Code');
    assert.equal(h.started.length, 0, '定时换码不应再走 startWorker');
    assert.equal(h.restarted.length, 1, '应用新 Code 重启 Worker');
    assert.equal(h.accounts[0].code, 'new-code-1');
    assert.equal(h.restarted[0].code, 'new-code-1');

    // 定时换码不进入自动连回计数，避免每天 24 次轮换耗尽 5 次预算。
    const status = h.service.getStatus('1');
    assert.equal(status.attempts, 0);
    assert.equal(status.failures, 0);
    assert.equal(status.rotateEnabled, true);

    // 每轮结束后重新排程，下一轮继续在区间内随机。
    assert.equal(h.scheduler.has('wx_rotate_1'), true);
    assert.equal(h.scheduler.getDelay('wx_rotate_1'), 55 * MINUTE);
});

test('关闭开关时不排程，也不会签发 Code', async t => {
    const h = createHarness({ enabled: false });
    t.after(h.cleanup);

    h.service.rescheduleAll();
    assert.equal(h.scheduler.has('wx_rotate_1'), false);

    h.settings.wxCodeRotate.enabled = true;
    h.service.rescheduleAll();
    assert.equal(h.scheduler.has('wx_rotate_1'), true);

    h.settings.wxCodeRotate.enabled = false;
    h.service.rescheduleAll();
    assert.equal(h.scheduler.has('wx_rotate_1'), false);
    assert.equal(h.issued.length, 0);
});

test('账号未运行或已停止时跳过换码；手动停止会清除排程', async t => {
    const h = createHarness({ enabled: true, running: false });
    t.after(h.cleanup);

    h.service.rescheduleAll();
    assert.equal(h.scheduler.has('wx_rotate_1'), true);

    await h.scheduler.run('wx_rotate_1');
    assert.equal(h.issued.length, 0, '离线账号不换码');
    assert.equal(h.restarted.length, 0);
    // 离线时按正常区间等待，交给自动连回处理，不进入 5–10 分钟失败重试。
    const nextDelay = h.scheduler.getDelay('wx_rotate_1');
    assert.ok(nextDelay >= 55 * MINUTE && nextDelay <= 65 * MINUTE, `nextDelay=${nextDelay}`);

    h.setRunning(true);
    h.service.onManualStop('1');
    assert.equal(h.scheduler.has('wx_rotate_1'), false);
});

test('换码返回旧 Code 时不重启、不写入账号，并保留下轮重试', async t => {
    const h = createHarness({ enabled: true });
    t.after(h.cleanup);
    // 覆盖 issueCode：返回与账号相同的旧 Code。
    h.service.shutdown();
    const scheduler = h.scheduler;
    scheduler.tasks.clear();

    const { createWxKickoutRecoveryService: createService } = require('../dist/runtime/wx-kickout-recovery');
    const service = createService({
        store: h.store,
        credentialStore: h.credentialStore,
        scheduler,
        now: () => h.nowRef.value,
        random: () => 0,
        isAccountRunning: () => true,
        startWorker: () => true,
        restartWorker: account => h.restarted.push({ ...account }),
        issueCode: async () => 'old-code',
        refreshLoginBuffer: async credential => credential,
        log: () => {},
        addAccountLog: () => {},
    });
    service.rescheduleAll();
    await scheduler.run('wx_rotate_1');

    assert.equal(h.restarted.length, 0, '旧 Code 不能用于重启');
    assert.equal(h.accounts[0].code, 'old-code');
    assert.equal(service.getStatus('1').failures, 0, '定时换码失败不占用自动连回失败计数');
    assert.equal(scheduler.has('wx_rotate_1'), true, '失败后仍会重试');
    const retryDelay = scheduler.getDelay('wx_rotate_1');
    assert.ok(retryDelay >= 5 * MINUTE && retryDelay <= 10 * MINUTE, `retryDelay=${retryDelay}`);
});

test('定时换码源码契约：配置归一化与恢复服务保持接线', () => {
    const configFile = 'core/src/services/wx-login/code-rotate-config.ts';
    const configSource = fs.readFileSync(path.resolve(__dirname, '../..', configFile), 'utf8');
    assert.match(configSource, /DEFAULT_WX_CODE_ROTATE/);
    assert.match(configSource, /normalizeWxCodeRotate/);

    const recoveryFile = 'core/src/runtime/wx-kickout-recovery.ts';
    const recoverySource = fs.readFileSync(path.resolve(__dirname, '../..', recoveryFile), 'utf8');
    assert.match(recoverySource, /'rotate'/);
    assert.match(recoverySource, /restartWorker!\(persisted\)/);
});

test('应用宝2渠道启用定时换码时也走重启流程，且不改写 autoStart', async t => {
    const h = createHarness({ enabled: true, provider: 'appstore2' });
    t.after(h.cleanup);
    h.accounts[0].autoStart = false;

    h.service.rescheduleAll();
    assert.equal(h.scheduler.has('wx_rotate_1'), true);

    await h.scheduler.run('wx_rotate_1');

    assert.equal(h.issued.length, 1);
    assert.equal(h.restarted.length, 1);
    assert.equal(h.started.length, 0);
    assert.equal(h.accounts[0].code, 'new-code-1');
    assert.equal(h.accounts[0].autoStart, false, '定时换码不应把账号重新标记为自动启动');
});
