export {};

const { createScheduler } = require('../services/scheduler');
const { TARGET_APP_ID, isWxPlatform } = require('../services/wx-login/constants');
const { getChannel } = require('../services/wx-login/channels/registry');
const {
    isDefinitiveWxCredentialError,
    isLoginBufferStageError,
    shouldRefreshForCodeError,
    sanitizeWxCredentialError,
} = require('../services/wx-login/credential-errors');
const {
    DEFAULT_WX_KICKOUT_RELOGIN,
    normalizeWxKickoutRelogin,
    resolveKickoutDelayMs,
    isCustomDelayActive,
    isReloginBudgetExhausted,
} = require('../services/wx-login/reconnect-config');
const {
    normalizeWxCodeRotate,
    resolveRotateDelayMs,
} = require('../services/wx-login/code-rotate-config');

const KEEPALIVE_AHEAD_MIN_MS = 35 * 60_000;
const KEEPALIVE_AHEAD_MAX_MS = 45 * 60_000;
const KEEPALIVE_MIGRATION_MIN_MS = 2_000;
const KEEPALIVE_MIGRATION_MAX_MS = 8_000;
const KEEPALIVE_RETRY_BASE_MS = 5 * 60_000;
const KEEPALIVE_RETRY_MAX_MS = 20 * 60_000;
const ROTATE_RETRY_MIN_MS = 5 * 60_000;
const ROTATE_RETRY_MAX_MS = 10 * 60_000;
const CREDENTIAL_NEAR_EXPIRY_MS = KEEPALIVE_AHEAD_MAX_MS;

interface RecoveryDeps {
    store: any;
    credentialStore: any;
    startWorker: (account: any) => boolean;
    /** 定时换码成功后用新 Code 重启 Worker；不提供时该能力自动跳过。 */
    restartWorker?: (account: any) => void;
    isAccountRunning?: (accountId: string) => boolean;
    issueCode: (loginBuffer: string, appId: string) => Promise<string>;
    refreshLoginBuffer: (credential: any, options?: any) => Promise<any>;
    scheduler?: any;
    log?: (tag: string, msg: string, extra?: any) => void;
    addAccountLog?: (action: string, msg: string, accountId?: string, accountName?: string, extra?: any) => void;
    now?: () => number;
    random?: () => number;
}

interface CodeRefreshResult {
    ok: boolean;
    account: any | null;
    started: boolean;
}

type CodeRefreshMode = 'relogin' | 'startup' | 'rotate';

function createWxKickoutRecoveryService(deps: RecoveryDeps) {
    const {
        store,
        credentialStore,
        startWorker,
        restartWorker,
        isAccountRunning,
        issueCode,
        refreshLoginBuffer,
    } = deps;
    const scheduler = deps.scheduler || createScheduler('wx_kickout_recovery');
    const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
    const random = typeof deps.random === 'function' ? deps.random : () => Math.random();
    const log = typeof deps.log === 'function' ? deps.log : () => {};
    const addAccountLog = typeof deps.addAccountLog === 'function' ? deps.addAccountLog : () => {};

    const recoveryState = new Map<string, { date: string; attempts: number; failures: number }>();
    const generations = new Map<string, number>();
    const pending = new Map<string, { reason: string; details: any }>();
    // 自动连回与启动前换 Code 共用同一条 singleflight，避免并发签发两个 Code。
    const codeRefreshInFlight = new Map<string, Promise<CodeRefreshResult>>();
    const credentialLocks = new Map<string, Promise<any>>();
    const keepaliveFailures = new Map<string, number>();
    // 关闭开关时递增，用于取消已经发出网络请求的自动连回；不复用 generation，
    // 以免影响不受开关限制的「启动前换 Code」。
    let reloginEpoch = 0;

    function safeLog(tag: string, msg: string, extra: any = {}): void {
        try { log(tag, msg, extra); } catch {}
    }

    function safeAccountLog(action: string, msg: string, accountId: string, accountName: string, extra: any = {}): void {
        try { addAccountLog(action, msg, accountId, accountName, extra); } catch {}
    }

    function keyOf(accountId: unknown): string {
        return String(accountId || '').trim();
    }

    function getConfig(): any {
        let raw: any = {};
        try {
            raw = typeof store.getLoginSettings === 'function' ? store.getLoginSettings() : {};
        } catch {}
        return normalizeWxKickoutRelogin(raw?.wxKickoutRelogin || DEFAULT_WX_KICKOUT_RELOGIN);
    }

    function findAccount(accountId: string): any {
        try {
            const data = store.getAccounts();
            const accounts = Array.isArray(data?.accounts) ? data.accounts : [];
            return accounts.find((item: any) => String(item?.id || '') === accountId) || null;
        } catch {
            return null;
        }
    }

    function getRecovery(accountId: string): { date: string; attempts: number; failures: number } {
        const key = keyOf(accountId);
        const date = new Date(now()).toISOString().slice(0, 10);
        const current = recoveryState.get(key);
        if (!current || current.date !== date) {
            const fresh = { date, attempts: 0, failures: 0 };
            recoveryState.set(key, fresh);
            return fresh;
        }
        return current;
    }

    /** 只读查看当日预算，避免状态轮询不断往 recoveryState 写条目。 */
    function peekRecovery(accountId: string): { date: string; attempts: number; failures: number } {
        const key = keyOf(accountId);
        const date = new Date(now()).toISOString().slice(0, 10);
        const current = recoveryState.get(key);
        return current && current.date === date ? current : { date, attempts: 0, failures: 0 };
    }

    function isReloginCurrent(epoch: number): boolean {
        return reloginEpoch === epoch && getConfig().enabled;
    }

    function generation(accountId: string): number {
        return generations.get(keyOf(accountId)) || 0;
    }

    function bumpGeneration(accountId: string): number {
        const key = keyOf(accountId);
        const next = generation(key) + 1;
        generations.set(key, next);
        return next;
    }

    function isCurrent(accountId: string, value: number): boolean {
        return generation(accountId) === value;
    }

    function reloginTaskName(accountId: string): string {
        return `relogin_${keyOf(accountId)}`;
    }

    function keepaliveTaskName(accountId: string): string {
        return `wx_keepalive_${keyOf(accountId)}`;
    }

    function rotateTaskName(accountId: string): string {
        return `wx_rotate_${keyOf(accountId)}`;
    }

    function getRotateConfig(): any {
        let raw: any = {};
        try {
            raw = typeof store.getLoginSettings === 'function' ? store.getLoginSettings() : {};
        } catch {}
        return normalizeWxCodeRotate(raw?.wxCodeRotate);
    }

    /**
     * 定时换码与自动连回相互独立：只要求账号正在运行且凭据可用。
     * 每轮结束后重新随机下一次间隔，而不是固定周期。
     */
    function armRotation(accountId: string, mode: 'normal' | 'retry' = 'normal'): boolean {
        const key = keyOf(accountId);
        const taskName = rotateTaskName(key);
        scheduler.clear(taskName);
        const cfg = getRotateConfig();
        if (!cfg.enabled || typeof restartWorker !== 'function' || isBlocked(key)) return false;
        const account = findAccount(key);
        if (!account || !isWxPlatform(account.platform)) return false;
        let record: any;
        try { record = credentialStore.get(key); } catch { return false; }
        if (!record || !record.loginBuffer) return false;
        // 与自动连回一致：不支持续期的扫码渠道（如雷电）定时换码也无法长期维持，直接跳过。
        if (!record.refreshToken || !getChannel(record.provider).canRefresh) return false;
        const expectedGeneration = generation(key);
        const delayMs = mode === 'retry'
            ? randomBetween(ROTATE_RETRY_MIN_MS, ROTATE_RETRY_MAX_MS)
            : resolveRotateDelayMs(cfg, random);
        scheduler.setTimeoutTask(taskName, delayMs, async () => {
            if (!isCurrent(key, expectedGeneration)) return;
            // 离线账号交给自动连回处理；这里只按正常区间等待，不进入 5–10 分钟失败重试。
            if (typeof isAccountRunning === 'function' && !isAccountRunning(key)) {
                armRotation(key, 'normal');
                return;
            }
            let rotated = false;
            try {
                rotated = await rotateCode(key);
            } catch {
                rotated = false;
            }
            if (!isCurrent(key, expectedGeneration)) return;
            armRotation(key, rotated ? 'normal' : 'retry');
        });
        return true;
    }

    function rotateCode(accountId: string): Promise<boolean> {
        const key = keyOf(accountId);
        if (!getRotateConfig().enabled || typeof restartWorker !== 'function') return Promise.resolve(false);
        if (isBlocked(key)) return Promise.resolve(false);
        if (typeof isAccountRunning === 'function' && !isAccountRunning(key)) return Promise.resolve(false);
        // 与自动连回/启动换码共用 singleflight 时，等待另一个请求没有意义：让本轮跳过，下轮再来。
        if (codeRefreshInFlight.has(key)) return Promise.resolve(false);
        return withCodeRefresh(key, 'timer_rotate', 'rotate').then((result: CodeRefreshResult) => result.ok && result.started);
    }

    function rescheduleRotations(): number {
        for (const id of allTrackedIds()) scheduler.clear(rotateTaskName(id));
        if (!getRotateConfig().enabled) return 0;
        let ids: string[] = [];
        try { ids = credentialStore.listAccountIds(); } catch { return 0; }
        let count = 0;
        for (const id of ids) {
            const account = findAccount(id);
            if (!account || !isWxPlatform(account.platform) || isBlocked(id)) continue;
            if (armRotation(id)) count += 1;
        }
        return count;
    }

    function isBlocked(accountId: string): boolean {
        try {
            return credentialStore.isBlocked(accountId) === true;
        } catch {
            return false;
        }
    }

    function clearRelogin(accountId: string): void {
        scheduler.clear(reloginTaskName(accountId));
        pending.delete(keyOf(accountId));
    }

    function blockCredential(accountId: string, accountName = ''): void {
        const key = keyOf(accountId);
        try { credentialStore.markBlocked(key); } catch {}
        scheduler.clear(reloginTaskName(key));
        scheduler.clear(keepaliveTaskName(key));
        pending.delete(key);
        bumpGeneration(key);
        safeAccountLog('wx_credential_blocked', '微信授权已明确失效，请重新扫码后再启用自动连回', key, accountName);
    }

    function randomBetween(minMs: number, maxMs: number): number {
        const low = Math.max(0, Math.floor(minMs));
        const high = Math.max(low, Math.floor(maxMs));
        const ratio = Math.max(0, Math.min(1, Number(random()) || 0));
        return low + Math.floor(ratio * (high - low + 1));
    }

    function keepaliveDelayMs(record: any, mode: 'normal' | 'retry'): number {
        if (mode === 'retry') {
            const failures = Math.max(1, keepaliveFailures.get(keyOf(record?.accountId)) || 1);
            const base = Math.min(KEEPALIVE_RETRY_MAX_MS, KEEPALIVE_RETRY_BASE_MS * (2 ** Math.min(2, failures - 1)));
            return base + randomBetween(0, 60_000);
        }
        const expiresAt = Number(record?.expiresAt) || 0;
        if (expiresAt <= 0) return randomBetween(KEEPALIVE_MIGRATION_MIN_MS, KEEPALIVE_MIGRATION_MAX_MS);
        const delay = expiresAt - now() - randomBetween(KEEPALIVE_AHEAD_MIN_MS, KEEPALIVE_AHEAD_MAX_MS);
        return delay > 0 ? Math.floor(delay) : randomBetween(KEEPALIVE_MIGRATION_MIN_MS, KEEPALIVE_MIGRATION_MAX_MS);
    }

    function withCredentialLock<T>(accountId: string, operation: () => Promise<T>): Promise<T> {
        const key = keyOf(accountId);
        const previous = credentialLocks.get(key) || Promise.resolve();
        const current = previous.catch(() => undefined).then(operation);
        credentialLocks.set(key, current);
        return current.finally(() => {
            if (credentialLocks.get(key) === current) credentialLocks.delete(key);
        });
    }

    /** 只刷新长凭据，不申请游戏 Code、不启动 Worker。 */
    async function refreshCredentialRecord(accountId: string, expectedGeneration: number, stillCurrent: () => boolean): Promise<any> {
        return withCredentialLock(accountId, async () => {
            const key = keyOf(accountId);
            const original = credentialStore.get(key);
            if (!original || !original.loginBuffer || !original.refreshToken) {
                throw new Error('缺少微信刷新凭证（refreshtoken），请重新扫码登录');
            }
            let lastFingerprint = String(original.fingerprint || '');
            const persistCheckpoint = (checkpoint: any): void => {
                const current = credentialStore.get(key);
                if (!current || String(current.fingerprint || '') !== lastFingerprint) return;
                const patch: any = {
                    openid: checkpoint.openid,
                    refreshToken: checkpoint.refreshToken,
                    accessToken: checkpoint.accessToken,
                    loginType: checkpoint.loginType,
                    expiresAt: checkpoint.expiresAt,
                    expiresIn: checkpoint.expiresIn,
                    observedAt: checkpoint.observedAt,
                };
                if (checkpoint.loginBuffer && checkpoint.loginBuffer !== current.loginBuffer) {
                    patch.loginBuffer = checkpoint.loginBuffer;
                }
                const updated = credentialStore.update(key, patch);
                if (updated) lastFingerprint = String(updated.fingerprint || '');
            };
            let result: any;
            try {
                result = await refreshLoginBuffer(original, {
                    shouldContinue: stillCurrent,
                    onCredentialsRefreshed: async (checkpoint: any) => { persistCheckpoint(checkpoint); },
                });
            } catch (error: any) {
                if (error?.rotatedCredential) persistCheckpoint(error.rotatedCredential);
                throw error;
            }
            if (!stillCurrent()) return null;
            persistCheckpoint(result);
            return credentialStore.get(key);
        });
    }

    /**
     * 换 Code 前刷新长凭据。refresh_token 已成功轮换（新 token 已由 checkpoint 落盘）、
     * 仅 login_buffer 阶段失败时，沿用已保存的 loginBuffer 继续换 Code，
     * 不因这一步的临时失败放弃整次自动连回。
     */
    async function refreshForCode(accountId: string, expectedGeneration: number, stillCurrent: () => boolean): Promise<any> {
        try {
            return await refreshCredentialRecord(accountId, expectedGeneration, stillCurrent);
        } catch (error: any) {
            const message = error?.message || error;
            if (error?.rotatedCredential && isLoginBufferStageError(message) && !isDefinitiveWxCredentialError(message)) {
                return credentialStore.get(keyOf(accountId));
            }
            throw error;
        }
    }

    /** 长凭据保活独立于自动连回开关：启动前换 Code 仍依赖有效 refresh token。 */
    function armKeepalive(accountId: string, mode: 'normal' | 'retry' = 'normal'): boolean {
        const key = keyOf(accountId);
        const taskName = keepaliveTaskName(key);
        scheduler.clear(taskName);
        if (isBlocked(key)) return false;
        let record: any;
        try { record = credentialStore.get(key); } catch { return false; }
        if (!record || !record.loginBuffer || !record.refreshToken) return false;
        const expectedGeneration = generation(key);
        const stillCurrent = () => isCurrent(key, expectedGeneration);
        const delayMs = keepaliveDelayMs({ ...record, accountId: key }, mode);
        scheduler.setTimeoutTask(taskName, delayMs, async () => {
            if (!stillCurrent()) return;
            try {
                const updated = await refreshCredentialRecord(key, expectedGeneration, stillCurrent);
                if (!updated || !stillCurrent()) return;
                credentialStore.update(key, { lastSuccessAt: now() });
                keepaliveFailures.delete(key);
                armKeepalive(key, 'normal');
            } catch (error: any) {
                if (!stillCurrent()) return;
                const message = sanitizeWxCredentialError(error);
                if (isDefinitiveWxCredentialError(error?.message || error)) {
                    const account = findAccount(key);
                    blockCredential(key, account?.name || '');
                    return;
                }
                const failures = (keepaliveFailures.get(key) || 0) + 1;
                keepaliveFailures.set(key, failures);
                const account = findAccount(key);
                safeAccountLog('wx_credential_refresh_failed', `微信凭据续期失败: ${message}`, key, account?.name || '', { failures });
                armKeepalive(key, 'retry');
            }
        });
        return true;
    }

    function formatDelay(ms: number): string {
        const minutes = Math.max(1, Math.round(ms / 60_000));
        return minutes >= 60 ? `${Math.round((minutes / 60) * 10) / 10} 小时` : `${minutes} 分钟`;
    }

    async function runCodeRefresh(accountId: string, reason: string, mode: CodeRefreshMode): Promise<CodeRefreshResult> {
        const key = keyOf(accountId);
        const failed: CodeRefreshResult = { ok: false, account: null, started: false };
        const cfg = getConfig();
        const epoch = reloginEpoch;
        if (mode === 'relogin' && !cfg.enabled) return failed;
        if (mode === 'rotate' && !getRotateConfig().enabled) return failed;
        const account = findAccount(key);
        if (!account || !isWxPlatform(account.platform)) return failed;
        const running = typeof isAccountRunning === 'function' ? isAccountRunning(key) : false;
        if (mode === 'rotate') {
            // 定时换码只针对在线账号；离线恢复交给自动连回，避免两套流程同时签发 Code。
            if (!running || typeof restartWorker !== 'function') return failed;
        } else if (running) {
            return failed;
        }
        let record: any;
        try { record = credentialStore.get(key); } catch { return failed; }
        if (!record || !record.loginBuffer || isBlocked(key)) return failed;
        const expectedGeneration = generation(key);
        const stillCurrent = () => isCurrent(key, expectedGeneration)
            && (mode !== 'relogin' || isReloginCurrent(epoch));
        const recovery = mode === 'relogin' ? getRecovery(key) : null;
        if (recovery && isReloginBudgetExhausted(cfg, recovery)) {
            safeAccountLog('auto_relogin_blocked', '自动连回已达每日上限或连续失败熔断，请检查网络或重新扫码', key, account.name, {
                reason, attempts: recovery.attempts, failures: recovery.failures, dailyLimit: cfg.dailyLimit,
            });
            return failed;
        }
        if (recovery) recovery.attempts += 1;
        let refreshed = false;
        try {
            const nearExpiry = !record.expiresAt || Number(record.expiresAt) <= now() + CREDENTIAL_NEAR_EXPIRY_MS;
            if (nearExpiry && record.refreshToken) {
                const updated = await refreshForCode(key, expectedGeneration, stillCurrent);
                if (!stillCurrent()) return failed;
                if (updated) { record = updated; refreshed = true; }
            }
            let code = '';
            try {
                code = String(await issueCode(record.loginBuffer, TARGET_APP_ID) || '').trim();
            } catch (error: any) {
                const message = String(error?.message || error || '');
                if (!refreshed && record.refreshToken && shouldRefreshForCodeError(message)) {
                    const updated = await refreshForCode(key, expectedGeneration, stillCurrent);
                    if (!stillCurrent()) return failed;
                    if (updated) { record = updated; refreshed = true; }
                    code = String(await issueCode(record.loginBuffer, TARGET_APP_ID) || '').trim();
                } else {
                    throw error;
                }
            }
            if (!stillCurrent()) return failed;
            if (!code) throw new Error('微信未返回新的 Code');
            // 一次性 Code 绝不重放；拿到与旧值相同的 Code 不能启动 Worker。
            if (code === String(account.code || '')) throw new Error('微信返回的 Code 与一次性旧 Code 相同');
            // 定时换码是后台轮换，不能顺手把用户手动停止的账号重新标记为自动启动。
            store.addOrUpdateAccount(mode === 'rotate'
                ? { id: key, code }
                : { id: key, code, autoStart: true });
            const persisted = findAccount(key);
            if (!persisted || String(persisted.code || '') !== code) throw new Error('账号 Code 保存失败');
            credentialStore.update(key, { lastSuccessAt: now() });
            armKeepalive(key, 'normal');
            if (mode === 'relogin') {
                if (typeof isAccountRunning === 'function' && isAccountRunning(key)) return failed;
                if (!stillCurrent()) return failed;
                const started = startWorker(persisted);
                if (started === false) throw new Error('账号启动被拒绝');
                if (recovery) recovery.failures = 0;
                keepaliveFailures.delete(key);
                clearRelogin(key);
                safeAccountLog('auto_relogin', `自动换取新 Code 并重新连接成功: ${account.name}`, key, account.name, { reason });
                safeLog('系统', `账号 ${account.name} 已自动连回`, { accountId: key, accountName: account.name, reason });
                return { ok: true, account: persisted, started: true };
            }
            if (mode === 'rotate') {
                if (!stillCurrent()) return failed;
                // 换码期间账号被手动停止、删除或关闭定时换码：丢弃本次重启，新 Code 留给下次启动。
                if (!getRotateConfig().enabled) return failed;
                if (typeof isAccountRunning === 'function' && !isAccountRunning(key)) return failed;
                clearRelogin(key);
                restartWorker!(persisted);
                safeAccountLog('auto_code_rotate', `定时换码完成，正在重新连接: ${account.name}`, key, account.name, { reason });
                safeLog('系统', `账号 ${account.name} 定时换码完成，已开始重连`, {
                    accountId: key, accountName: account.name, reason,
                });
                return { ok: true, account: persisted, started: true };
            }
            safeAccountLog('startup_code_refresh', `启动前已自动换取新 Code: ${account.name}`, key, account.name);
            return { ok: true, account: persisted, started: false };
        } catch (error: any) {
            const message = sanitizeWxCredentialError(error);
            if (mode === 'relogin') {
                // 开关关闭导致的取消不是失败，不应误记失败次数或阻断凭据。
                if (!isReloginCurrent(epoch)) return failed;
                if (isDefinitiveWxCredentialError(error?.message || error)) {
                    blockCredential(key, account.name);
                    safeAccountLog('auto_relogin_blocked', '微信授权已明确失效，请重新扫码后再继续自动连回', key, account.name, { reason });
                    return failed;
                }
                if (!stillCurrent()) return failed;
                if (recovery) recovery.failures += 1;
                safeAccountLog('auto_relogin_failed', `自动连回失败: ${message}`, key, account.name, {
                    reason, attempt: recovery?.attempts || 0, failures: recovery?.failures || 0,
                });
                safeLog('错误', `账号 ${account.name} 自动连回失败: ${message}`, { accountId: key, accountName: account.name, reason });
                if (recovery && isReloginBudgetExhausted(cfg, recovery)) {
                    safeAccountLog('auto_relogin_blocked', '自动连回已达每日上限或连续失败熔断，请检查网络或重新扫码', key, account.name, {
                        reason, attempts: recovery.attempts, failures: recovery.failures, dailyLimit: cfg.dailyLimit,
                    });
                }
                return failed;
            }
            if (mode === 'rotate') {
                if (isDefinitiveWxCredentialError(error?.message || error)) {
                    blockCredential(key, account.name);
                    safeAccountLog('auto_code_rotate_blocked', '微信授权已明确失效，已停止定时换码，请重新扫码登录', key, account.name, { reason });
                } else {
                    // 失败发生在停止 Worker 之前：旧连接仍在运行，下一轮继续尝试即可。
                    safeAccountLog('auto_code_rotate_failed', `定时换码失败: ${message}`, key, account.name, { reason });
                    safeLog('错误', `账号 ${account.name} 定时换码失败: ${message}`, {
                        accountId: key,
                        accountName: account.name,
                        reason,
                    });
                }
                return failed;
            }
            if (isDefinitiveWxCredentialError(error?.message || error)) {
                blockCredential(key, account.name);
            }
            safeAccountLog('startup_code_refresh_failed', `启动前自动换 Code 失败: ${message}`, key, account.name);
            safeLog('错误', `账号 ${account.name} 启动前自动换 Code 失败: ${message}`, {
                accountId: key,
                accountName: account.name,
            });
            return failed;
        }
    }

    function withCodeRefresh(accountId: string, reason: string, mode: CodeRefreshMode): Promise<CodeRefreshResult> {
        const key = keyOf(accountId);
        const running = codeRefreshInFlight.get(key);
        if (running) return running;
        const task = runCodeRefresh(key, reason, mode);
        codeRefreshInFlight.set(key, task);
        return task.finally(() => {
            if (codeRefreshInFlight.get(key) === task) codeRefreshInFlight.delete(key);
        });
    }

    async function refreshAccountCode(accountId: string, reason = 'manual_relogin'): Promise<boolean> {
        const result = await withCodeRefresh(accountId, reason, 'relogin');
        return result.ok && result.started;
    }

    async function refreshCodeForStartup(accountId: string): Promise<any | null> {
        const result = await withCodeRefresh(accountId, 'startup_recovery', 'startup');
        return result.ok ? result.account : null;
    }

    function scheduleKickoutRelogin(accountId: string, reason: string, details: any = {}): boolean {
        const key = keyOf(accountId);
        const cfg = getConfig();
        if (!cfg.enabled) return false;
        const account = findAccount(key);
        if (!account || !isWxPlatform(account.platform)) return false;
        // 手动停止会把 autoStart 落盘为 false；此时即使收到迟到的掉线事件也不能自动拉起。
        if (account.autoStart === false) return false;
        let record: any;
        try { record = credentialStore.get(key); } catch { return false; }
        if (!record || !record.loginBuffer) {
            safeAccountLog('auto_relogin_unavailable', '该账号没有可复用的微信凭据，请重新扫码一次后再启用自动连回', key, account.name);
            return false;
        }
        // 雷电这类一次性票据没有刷新能力，排程只会反复失败，直接提示重扫。
        if (!getChannel(record.provider).canRefresh || !record.refreshToken) {
            safeAccountLog('auto_relogin_unavailable', '该账号的扫码渠道不支持自动续期，掉线后需要重新扫码', key, account.name, { reason });
            return false;
        }
        if (isBlocked(key)) {
            safeAccountLog('auto_relogin_blocked', '微信授权已失效，无法自动连回，请在面板重新扫码登录', key, account.name, { reason });
            return false;
        }
        // 换码请求在途时不要重复排程；pending/scheduler 守卫无法覆盖 timer 回调已启动的阶段。
        if (codeRefreshInFlight.has(key)) return true;
        if (pending.has(key) && typeof scheduler.has === 'function' && scheduler.has(reloginTaskName(key))) return true;
        const recovery = getRecovery(key);
        if (isReloginBudgetExhausted(cfg, recovery)) {
            safeAccountLog('auto_relogin_blocked', '自动连回已达每日上限或连续失败熔断，请检查网络或重新扫码', key, account.name, {
                reason, attempts: recovery.attempts, failures: recovery.failures, dailyLimit: cfg.dailyLimit,
            });
            return false;
        }
        const delayMs = resolveKickoutDelayMs(cfg, recovery.attempts, now());
        const custom = isCustomDelayActive(cfg, now());
        const expectedGeneration = generation(key);
        const stillCurrent = () => isCurrent(key, expectedGeneration);
        const epoch = reloginEpoch;
        scheduler.clear(reloginTaskName(key));
        pending.set(key, { reason, details });
        scheduler.setTimeoutTask(reloginTaskName(key), delayMs, async () => {
            pending.delete(key);
            if (!stillCurrent() || !isReloginCurrent(epoch)) return;
            // Worker 未真正停机时不消耗每日预算反复重试，等后续离线事件重新排程。
            if (typeof isAccountRunning === 'function' && isAccountRunning(key)) {
                safeAccountLog('auto_relogin_skipped', '账号仍在运行，已跳过本次自动连回', key, account.name, { reason });
                return;
            }
            try {
                const ok = await refreshAccountCode(key, reason);
                if (!ok && stillCurrent() && isReloginCurrent(epoch) && !isBlocked(key)) scheduleKickoutRelogin(key, reason, details);
            } catch {
                if (stillCurrent() && isReloginCurrent(epoch) && !isBlocked(key)) scheduleKickoutRelogin(key, reason, details);
            }
        });
        // 等待期间只滚动长凭据，不提前申请 Code 或启动 Worker。
        armKeepalive(key, 'normal');
        const delayText = `${custom ? '自定义 ' : ''}${formatDelay(delayMs)}`;
        const reasonText = reason === 'disconnect' ? '连接已断开' : '被踢下线或登录态失效';
        safeAccountLog('kickout_relogin_scheduled', `${reasonText}，${delayText}后自动连回（今日第 ${recovery.attempts + 1} 次）`, key, account.name, {
            reason, delayMs, attempt: recovery.attempts + 1, custom,
        });
        safeLog('系统', `账号 ${account.name} ${delayText}后自动尝试连回`, {
            accountId: key, accountName: account.name, reason, delayMs, attempt: recovery.attempts + 1,
        });
        return true;
    }

    function onTerminalEvent(accountId: string, kind: string, payload: any = {}): boolean {
        const key = keyOf(accountId);
        if (kind === 'kickout') return scheduleKickoutRelogin(key, 'kickout', payload);
        if (kind === 'ws_400') return scheduleKickoutRelogin(key, 'ws_400', payload);
        // 心跳超时/普通断线同样需要新 Code 才能重连：服务端维护或网络恢复后自动连回，
        // 否则账号会一直停在 disconnect_stop，直到人工启动或重新扫码。
        if (kind === 'disconnect') return scheduleKickoutRelogin(key, 'disconnect', payload);
        return false;
    }

    function bindCredential(accountId: string): any {
        const key = keyOf(accountId);
        bumpGeneration(key);
        clearRelogin(key);
        scheduler.clear(keepaliveTaskName(key));
        keepaliveFailures.delete(key);
        recoveryState.delete(key);
        try { credentialStore.clearBlocked(key); } catch {}
        armKeepalive(key, 'normal');
        armRotation(key);
        const account = findAccount(key);
        safeAccountLog('wx_credential_bound', '已保存微信自动连回凭据', key, account?.name || '');
        return getStatus(key);
    }

    function onManualStart(accountId: string): void {
        const key = keyOf(accountId);
        bumpGeneration(key);
        clearRelogin(key);
        armKeepalive(key, 'normal');
        armRotation(key);
    }

    function onManualStop(accountId: string): void {
        const key = keyOf(accountId);
        bumpGeneration(key);
        clearRelogin(key);
        scheduler.clear(rotateTaskName(key));
        // 手动停止只取消自动连回排程；长凭据仍需续期，否则长期停用后只能重新扫码。
        armKeepalive(key, 'normal');
    }

    function forgetAccount(accountId: string): void {
        const key = keyOf(accountId);
        bumpGeneration(key);
        clearRelogin(key);
        scheduler.clear(keepaliveTaskName(key));
        scheduler.clear(rotateTaskName(key));
        keepaliveFailures.delete(key);
        recoveryState.delete(key);
        try { credentialStore.delete(key); } catch {}
    }

    /** 内存里出现过的账号与已持久化凭据账号的并集。 */
    function allTrackedIds(): Set<string> {
        const ids = new Set<string>([
            ...recoveryState.keys(),
            ...pending.keys(),
            ...generations.keys(),
        ]);
        try {
            for (const id of credentialStore.listAccountIds()) ids.add(id);
        } catch {}
        return ids;
    }

    function cancelReloginTasks(): void {
        // 递增 epoch 会让所有在途的自动连回在下一个检查点退出；
        // 只影响自动连回，不影响不受开关限制的启动前换 Code 与凭据保活。
        reloginEpoch += 1;
        for (const id of allTrackedIds()) clearRelogin(id);
        pending.clear();
    }

    function rescheduleAll(): number {
        // 定时换码与自动连回开关互相独立，先按自己的开关重排。
        rescheduleRotations();
        if (!getConfig().enabled) {
            cancelReloginTasks();
            return 0;
        }
        let count = 0;
        let ids: string[] = [];
        try { ids = credentialStore.listAccountIds(); } catch { return 0; }
        for (const id of ids) {
            const account = findAccount(id);
            if (!account || !isWxPlatform(account.platform) || isBlocked(id)) continue;
            if (armKeepalive(id, 'normal')) count += 1;
        }
        return count;
    }

    function getStatus(accountId: string): any {
        const key = keyOf(accountId);
        const cfg = getConfig();
        const recovery = peekRecovery(key);
        let credentialStatus: any = { bound: false, blocked: false, credentialReady: false, expiresAt: 0, lastSuccessAt: 0 };
        try { credentialStatus = credentialStore.describe(key); } catch {}
        let nextRunAt = 0;
        let nextRotateAt = 0;
        try {
            const snapshot = typeof scheduler.getSnapshot === 'function' ? scheduler.getSnapshot() : null;
            const task = snapshot?.tasks?.find((item: any) => item.name === reloginTaskName(key));
            nextRunAt = Number(task?.nextRunAt) || 0;
            const rotateTask = snapshot?.tasks?.find((item: any) => item.name === rotateTaskName(key));
            nextRotateAt = Number(rotateTask?.nextRunAt) || 0;
        } catch {}
        const rotateCfg = getRotateConfig();
        return {
            enabled: cfg.enabled,
            ...credentialStatus,
            pending: pending.has(key),
            nextRunAt,
            attempts: recovery.attempts,
            failures: recovery.failures,
            delayMinutes: cfg.delayMinutes,
            dailyLimit: cfg.dailyLimit,
            validUntil: cfg.validUntil,
            rotateEnabled: rotateCfg.enabled,
            rotateMinIntervalMinutes: rotateCfg.minIntervalMinutes,
            rotateMaxIntervalMinutes: rotateCfg.maxIntervalMinutes,
            nextRotateAt,
        };
    }

    function shutdown(): void {
        cancelReloginTasks();
        for (const id of allTrackedIds()) {
            scheduler.clear(keepaliveTaskName(id));
            scheduler.clear(rotateTaskName(id));
        }
    }

    return {
        onTerminalEvent,
        scheduleKickoutRelogin,
        refreshAccountCode,
        refreshCodeForStartup,
        rotateCode,
        rescheduleRotations,
        bindCredential,
        onManualStart,
        onManualStop,
        forgetAccount,
        rescheduleAll,
        getStatus,
        shutdown,
    };
}

module.exports = { createWxKickoutRecoveryService };
