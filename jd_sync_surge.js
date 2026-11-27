// ==========================================
// JD wskey + cookie 同步青龙（Surge http-request 脚本）
// 【本次修改】
// 1. 通知收敛：删除"启动/保存/单个变量成功"等所有中间弹窗，
//    只在一次真正同步结束后弹 1 条汇总（成功或失败）；
//    数据与上次同步相比没变化时 → 完全静默，不同步也不弹窗
// 2. 同步更准：
//    - Cookie 头大小写不敏感读取，兼容数组形式；请求 body 里
//      带 wskey/pt_key/pin 的也能提取
//    - 以"解码后的 pin"作为账号主键；wskey 记录所属 pin，
//      同步时用 wskey 自己的 pin 组装 JD_WSCK，多账号不串号
//    - findEnv 同时按编码/解码 pin 值 + 备注匹配，避免重复创建
// 3. 触发规则：只有 pin + pt_key 的请求触发同步；
//    只有 wskey 的请求只静默入库，等 pt_key 请求一起同步
// 4. 修复 token "无 token" 分支 throw 被 catch、不走重试的 bug
// ==========================================

const QL_URL = 'https://www-al.r47308557.nyat.app:53505';
const QL_CLIENT_ID = 'Y57RsFPVBbz-';
const QL_CLIENT_SECRET = 'UmUwXTnVE0qM1_pLCRNCfvdA';

// ======================
// 存储 / 日志
// ======================
const S = {
    get: k => { try { return $persistentStore.read(k); } catch { return null; } },
    set: (k, v) => { try { $persistentStore.write(String(v), k); } catch {} }
};
const log = (...args) => console.log('[JD]', ...args);

// ======================
// 通知：只在一个同步流程结束时调用一次
// ======================
function notifyOnce(title, subtitle, body) {
    $notification.post(title, subtitle || '', body || '');
    log('NOTIFY:', title);
}

// ======================
// 解析请求
// ======================
const headers = $request.headers || {};
const url = $request.url || '';
const body = typeof $request.body === 'string' ? $request.body : '';

// 大小写不敏感取 header，兼容 Surge 返回数组的情况
function getHeader(name) {
    for (const k in headers) {
        if (k.toLowerCase() === name.toLowerCase()) {
            const v = headers[k];
            return Array.isArray(v) ? v.join('; ') : String(v);
        }
    }
    return '';
}

const cookie = getHeader('Cookie');

if (!cookie && !body) {
    log('NO COOKIE / NO BODY');
    $done({});
} else {
    main();
}

// 从 cookie 或 body 里取字段（分隔符兼容 ; 和 &）
function pick(key) {
    const re = new RegExp('(?:^|[;&])\\s*' + key + '=([^;&\\s]+)');
    const c = (cookie.match(re) || [])[1] || '';
    if (c) return c;
    return (body.match(re) || [])[1] || '';
}

function decode(s) {
    try { return decodeURIComponent(s); } catch { return s; }
}

function main() {
    // ======================
    // 提取字段（cookie 优先，body 兜底）
    // ======================
    let pin    = pick('pin') || pick('pt_pin');
    let wskey  = pick('wskey');
    let ptKey  = pick('pt_key');

    log('URL:', url.substring(0, 60));
    log('pin:', pin ? 'YES' : 'NO',
        'wskey:', wskey ? 'YES' : 'NO',
        'pt_key:', ptKey ? 'YES' : 'NO');

    if (!pin) {
        log('NO PIN, exit');
        $done({});
        return;
    }

    // 账号主键：解码后的 pin（不同请求里编码形式可能不同）
    const pinKey = decode(pin);

    // ======================
    // 账号记录：按 pinKey 独立存储，wskey 记录所属 pin
    // ======================
    const REC_KEY = 'JD_ACC_' + pinKey;
    let rec = {};
    try { rec = JSON.parse(S.get(REC_KEY) || '{}') || {}; } catch {}

    let updated = false;

    if (wskey) {
        // wskey 用它所在请求里的 pin 组装，防止多账号串号
        if (rec.wskey !== wskey || rec.wskeyPin !== pin) {
            log('WSKEY captured/changed');
            updated = true;
        }
        rec.wskey = wskey;
        rec.wskeyPin = pin;
    }

    if (ptKey) {
        // pt_key 和 pin 必须来自同一个请求的同一份 cookie
        const ck = `pt_key=${ptKey};pt_pin=${pin};`;
        if (rec.cookie !== ck) {
            log('COOKIE captured/changed');
            updated = true;
        }
        rec.cookie = ck;
    }

    if (updated) S.set(REC_KEY, JSON.stringify(rec));

    // ======================
    // 只有 wskey、没有 pt_key：只入库，不同步（静默）
    // ======================
    if (!ptKey) {
        log('WSKEY-only request: saved, waiting for pt_key request');
        $done({});
        return;
    }

    // ======================
    // 带 pin + pt_key：决定是否真的需要同步
    // 与上次已同步成功的值比对，没变化 → 静默结束
    // ======================
    const tasks = [];
    if (rec.wskey) {
        tasks.push({ name: 'JD_WSCK', value: `pin=${rec.wskeyPin};wskey=${rec.wskey};` });
    }
    if (rec.cookie) {
        tasks.push({ name: 'JD_COOKIE', value: rec.cookie });
    }

    if (tasks.length === 0) {
        log('Nothing to sync (no wskey captured yet)');
        $done({});
        return;
    }

    const SYNCED_KEY = 'JD_SYNCED_' + pinKey;
    let synced = {};
    try { synced = JSON.parse(S.get(SYNCED_KEY) || '{}') || {}; } catch {}

    const changed = tasks.some(t => synced[t.name] !== t.value);
    log('changed:', changed);

    if (!changed) {
        log('Values unchanged since last sync, silent exit');
        $done({});
        return;
    }

    // 短锁：只防同一秒内并发重复触发；有变化时直接放行
    const LOCK_KEY = 'JD_LOCK_' + pinKey;
    const now = Date.now();
    const lastLock = parseInt(S.get(LOCK_KEY) || '0');
    if (now - lastLock < 5000) {
        log('Brief lock, exit');
        $done({});
        return;
    }
    S.set(LOCK_KEY, now);

    log('Syncing:', tasks.map(t => t.name).join(' + '), 'for', pinKey);

    // ======================
    // TOKEN（带重试）
    // ======================
    function getToken(cb, retries = 0) {
        const MAX_RETRIES = 2, RETRY_DELAY = 1000;
        const tokenUrl = QL_URL + '/open/auth/token?client_id=' + encodeURIComponent(QL_CLIENT_ID) +
                         '&client_secret=' + encodeURIComponent(QL_CLIENT_SECRET);

        $httpClient.get(tokenUrl, function (err, res, respBody) {
            let token = null, reason = '';

            if (err) {
                reason = err.message || String(err);
            } else {
                try {
                    const j = JSON.parse(respBody);
                    token = (j.data && j.data.token) || null;
                    if (!token) reason = j.message || 'no token in response';
                } catch {
                    reason = 'bad response: ' + String(respBody).substring(0, 60);
                }
            }

            if (token) {
                log('Token OK (retry: ' + retries + ')');
                cb(token);
                return;
            }

            // 【修复】任何失败（含"无 token"）都走统一重试，不再被 catch 吞掉
            if (retries < MAX_RETRIES) {
                log('Token failed:', reason, '| retry ' + (retries + 1));
                setTimeout(() => getToken(cb, retries + 1), RETRY_DELAY);
            } else {
                log('Token failed after ' + MAX_RETRIES + ' retries:', reason);
                finish(false, 'Token 获取失败: ' + reason);
            }
        });
    }

    // ======================
    // 查找 ENV（按编码/解码 pin + 备注匹配，避免重复创建）
    // ======================
    function findEnv(token, name, cb) {
        const pins = [pin, pinKey, rec.wskeyPin || '', decode(rec.wskeyPin || '')]
            .filter(p => p);
        const searchUrl = QL_URL + '/open/envs?searchValue=' + encodeURIComponent(name) + '&t=' + Date.now();

        $httpClient.get({ url: searchUrl, headers: { Authorization: 'Bearer ' + token } }, function (err, res, respBody) {
            if (err || !respBody) { cb(null); return; }
            try {
                const list = JSON.parse(respBody).data || [];
                const env = list.find(x =>
                    x.name === name && x.value &&
                    (pins.some(p => x.value.includes(p)) || String(x.remarks || '').includes(pinKey))
                );
                log('ENV', name, env ? 'FOUND (id:' + env.id + ')' : 'NEW');
                cb(env || null);
            } catch { cb(null); }
        });
    }

    function enableEnv(token, id) {
        if (!id) return;
        $httpClient.put({
            url: QL_URL + '/open/envs/enable?t=' + Date.now(),
            headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
            body: JSON.stringify([id])
        }, () => {});
    }

    // ======================
    // 同步单个变量
    // ======================
    function syncOne(token, task, cb) {
        findEnv(token, task.name, function (env) {
            const reqHeaders = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
            const commonBody = { name: task.name, value: task.value, remarks: pinKey };

            const doRequest = function (done) {
                if (env && env.id) {
                    log('UPDATE', task.name);
                    $httpClient.put({
                        url: QL_URL + '/open/envs?t=' + Date.now(),
                        headers: reqHeaders,
                        body: JSON.stringify(Object.assign({ id: env.id }, commonBody))
                    }, done);
                } else {
                    log('CREATE', task.name);
                    $httpClient.post({
                        url: QL_URL + '/open/envs?t=' + Date.now(),
                        headers: reqHeaders,
                        body: JSON.stringify([commonBody])
                    }, done);
                }
            };

            doRequest(function (err, res, respBody) {
                let ok = false, msg = '';
                if (err || !respBody) {
                    msg = '网络错误';
                } else {
                    try {
                        const r = JSON.parse(respBody);
                        if (r.code === 200) {
                            ok = true;
                            msg = env ? '更新成功' : '首次写入';
                        } else {
                            msg = r.message || 'code ' + r.code;
                        }
                    } catch {
                        msg = '响应解析失败';
                    }
                }

                log(task.name, ok ? 'OK' : 'FAIL:', msg);
                if (ok && env && env.id) enableEnv(token, env.id);
                cb(ok, msg, env ? 'update' : 'create');
            });
        });
    }

    // ======================
    // 主流程：顺序同步 → 汇总 → 只弹 1 条通知
    // ======================
    getToken(function (token) {
        if (!token) return; // finish 已在 getToken 内调用

        const results = [];
        let i = 0;

        function next() {
            if (i >= tasks.length) {
                const allOk = results.every(r => r.ok);
                const lines = results.map(r =>
                    (r.ok ? '✅ ' : '❌ ') + r.name + '（' + r.msg + '）'
                ).join('\n');
                finish(allOk, lines);
                return;
            }
            const task = tasks[i++];
            syncOne(token, task, function (ok, msg, kind) {
                results.push({ name: task.name, ok: ok, msg: msg, kind: kind });
                next();
            });
        }
        next();
    });

    // 唯一的通知出口
    function finish(success, detail) {
        if (success) {
            // 记录本次已同步成功的值，之后相同值不再重复同步/弹窗
            const syncedNow = {};
            tasks.forEach(t => { syncedNow[t.name] = t.value; });
            S.set(SYNCED_KEY, JSON.stringify(syncedNow));
            notifyOnce('✅ 京东同步完成', '账号: ' + pinKey, detail);
        } else {
            notifyOnce('⚠️ 京东同步失败', '账号: ' + pinKey, detail);
        }
        $done({});
    }
}
