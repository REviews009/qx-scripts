// ==========================================
// JD wskey + cookie 同步青龙（Loon 版 · 老婆手机）
// 与 Surge 最终版同一套设计：
//   1. wskey + cookie 两个都到手才同步，缺一个只静默等待
//      （10 秒后提示一次"仍在等待 WSKEY"，每会话一次）
//   2. 距上次京东流量超过 30 秒 → 新会话，清空缓存抓全新值，
//      绝不使用旧缓存上传
//   3. 会话内值变化（重新登录）自动解锁重新同步
//   4. 每账号每会话只同步一次
//   5. 通知精简为一轮最多 2~3 条：
//      ⏳ 开始同步 → ✅ 同步成功 / ⚠️ 同步失败（+可能的等待提示）
//      抓取过程全部静默入库，避免并发竞态造成弹窗轰炸
//   6. 多账号支持：wskey/cookie 各随自己的 pin，不串号
//
// Loon http-request 脚本配置示例：
//   [Script]
//   http-request ^https?:\/\/[^=]*\.jd\.com.* script-path=jd-qinglong-sync-loon.js, requires-body=true, tag=JD同步青龙
// ==========================================

const QL_URL = 'https://www.u3866327.nyat.app:55582';
const QL_CLIENT_ID = 'XvlGPHERmo1-';
const QL_CLIENT_SECRET = 'd8-pKcFXf3FJsvcp9zNlnc-v';

const SESSION_GAP_MS = 30 * 1000;   // 超过 30 秒无京东流量 → 下次算新会话
const WSKEY_WAIT_MS  = 10 * 1000;   // 只有 cookie 时 10 秒后提示一次
const RETRY_GAP_MS   = 8 * 1000;    // 同账号两次同步尝试最小间隔
const NOTIFY_GAP_MS  = 5000;        // 同类通知最小冷却

const DEBUG = true;

// ======================
// 存储 / 日志 / 通知
// ======================
const S = {
    get: k => { try { return $persistentStore.read(k); } catch { return null; } },
    set: (k, v) => { try { $persistentStore.write(String(v), k); } catch {} }
};
const log = (...args) => { if (DEBUG) console.log('[JD]', ...args); };

function notify(type, title, subtitle, body) {
    const key = 'JD_NT#' + type;
    const last = parseInt(S.get(key) || '0');
    if (Date.now() - last < NOTIFY_GAP_MS) {
        log('NOTIFY skip (cooldown):', type);
        return;
    }
    S.set(key, Date.now());
    $notification.post(title, subtitle || '', body || '');
    log('NOTIFY:', type, '|', title, '|', subtitle || '');
}

// ======================
// 解析请求
// ======================
const headers = $request.headers || {};
const url = $request.url || '';
const body = typeof $request.body === 'string' ? $request.body : '';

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
log('URL:', url.substring(0, 80));

if (!cookie && !body) {
    log('NO COOKIE / NO BODY');
    $done({});
} else {
    main();
}

// 三级查找：cookie → body → URL 参数
function pick(key) {
    const ckRe = new RegExp('(?:^|;|&|\\s)\\s*' + key + '=([^;&\\s]+)');
    let m = cookie.match(ckRe) || body.match(ckRe);
    if (m && m[1]) return m[1];
    m = url.match(new RegExp('[?&]' + key + '=([^?&\\s]+)'));
    return (m && m[1]) ? m[1] : '';
}

function decode(s) {
    try { return decodeURIComponent(s); } catch { return s; }
}

// ======================
// 状态
// st = { act, waitNotified, orphan:{wskey,t},
//        accts: { pinKey: { wskey, wskeyPin, ck, ckPin, ckTime, synced, lastTry } } }
// ======================
function loadState() {
    try { return JSON.parse(S.get('JD_STATE')) || null; } catch { return null; }
}
function saveState(st) { S.set('JD_STATE', JSON.stringify(st)); }

function main() {
    const pin   = pick('pin') || pick('pt_pin');
    const wskey = pick('wskey');
    const ptKey = pick('pt_key');

    log('pin:', pin ? 'YES' : 'NO',
        '| wskey:', wskey ? 'YES' : 'NO',
        '| pt_key:', ptKey ? 'YES' : 'NO');

    if (!wskey && !ptKey) {
        log('Nothing to capture');
        $done({});
        return;
    }

    const now = Date.now();
    let st = loadState();

    // ---------- 会话判断：超时 → 全新会话，清空重来 ----------
    if (!st || now - (st.act || 0) > SESSION_GAP_MS) {
        st = { act: now, waitNotified: false, orphan: null, accts: {} };
        log('=== NEW SESSION, all caches cleared ===');
    }
    st.act = now;

    // ---------- 无 pin：wskey 暂存（静默），等带 pin 的请求认领 ----------
    if (!pin) {
        if (wskey && (!st.orphan || st.orphan.wskey !== wskey)) {
            st.orphan = { wskey: wskey, t: now };
        }
        saveState(st);
        log('NO PIN, wskey stashed silently');
        $done({});
        return;
    }

    const pinKey = decode(pin);
    let a = st.accts[pinKey];
    if (!a) {
        a = st.accts[pinKey] = {
            wskey: '', wskeyPin: '', ck: '', ckPin: '', ckTime: 0,
            synced: false, lastTry: 0
        };
    }

    // ---------- 认领无主 wskey（10 分钟内有效，静默） ----------
    if (!a.wskey && st.orphan && st.orphan.wskey && now - st.orphan.t < 10 * 60 * 1000) {
        log('Adopt orphan wskey for', pinKey);
        a.wskey = st.orphan.wskey;
        a.wskeyPin = pin;
        st.orphan = null;
    }

    // ---------- 抓取 wskey（静默入库，变化则解锁重同步） ----------
    if (wskey && a.wskey !== wskey) {
        if (a.wskey) log('WSKEY changed for', pinKey, '→ unlock resync');
        a.wskey = wskey;
        a.wskeyPin = pin;
        a.synced = false;
    }

    // ---------- 抓取 cookie（静默入库，变化则解锁重同步） ----------
    if (ptKey) {
        const ck = `pt_key=${ptKey};pt_pin=${pin};`;
        if (a.ck !== ck) {
            if (a.ck) log('COOKIE changed for', pinKey, '→ unlock resync');
            a.ck = ck;
            a.ckPin = pin;
            a.ckTime = now;
            a.synced = false;
        }
    }

    // ---------- 只有 cookie、还没等到 wskey：每会话提示一次 ----------
    if (a.ck && !a.wskey && !st.waitNotified && now - a.ckTime > WSKEY_WAIT_MS) {
        st.waitNotified = true;
        saveState(st);
        notify('WAIT#' + pinKey, '⌛ 仍在等待 WSKEY', '账号: ' + pinKey,
            '已获取 Cookie，拿到 WSKEY 后自动同步');
        $done({});
        return;
    }

    // ---------- 【硬性条件】两个都到手才同步 ----------
    if (!a.wskey || !a.ck) {
        saveState(st);
        log('Need BOTH. wskey:', !!a.wskey, '| cookie:', !!a.ck, '| keep waiting');
        $done({});
        return;
    }

    // cookie 必须属于当前账号（多账号防串号）
    if (a.ckPin !== pin && decode(a.ckPin) !== pinKey) {
        saveState(st);
        log('Cookie belongs to another pin, skip');
        $done({});
        return;
    }

    // 本会话该账号已同步过且值未变 → 静默
    if (a.synced) {
        saveState(st);
        log('Already synced this session for', pinKey);
        $done({});
        return;
    }

    // 失败重试节流
    if (now - a.lastTry < RETRY_GAP_MS) {
        saveState(st);
        log('Retry throttle for', pinKey);
        $done({});
        return;
    }
    a.lastTry = now;
    saveState(st);   // 抓取结果先落盘，再开始网络操作

    // ---------- 组装任务（只用本会话全新值） ----------
    const wkPin = a.wskeyPin || pin;
    const tasks = [
        { name: 'JD_WSCK',   value: `pin=${wkPin};wskey=${a.wskey};` },
        { name: 'JD_COOKIE', value: a.ck }
    ];

    log('BOTH captured. Syncing:', tasks.map(t => t.name).join(' + '), 'for', pinKey);

    // 唯一的"开始"通知：把抓取结果合并进这一条
    notify('SYNC_GO#' + pinKey, '⏳ 开始同步到青龙',
        '账号: ' + pinKey,
        '已抓取 WSKEY + Cookie，正在写入青龙');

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
                } catch { reason = '响应解析失败'; }
            }

            if (token) { log('Token OK'); cb(token); return; }

            if (retries < MAX_RETRIES) {
                log('Token failed:', reason, '| retry ' + (retries + 1));
                setTimeout(() => getToken(cb, retries + 1), RETRY_DELAY);
            } else {
                finish(false, '无法连接青龙：' + reason);
            }
        });
    }

    // ======================
    // 查找 ENV（编码/解码 pin + 备注匹配）
    // ======================
    function findEnv(token, name, cb) {
        const pins = [pin, pinKey, wkPin, decode(wkPin)].filter(p => p);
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

            const doRequest = done => {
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
                        if (r.code === 200) { ok = true; msg = env ? '更新成功' : '首次写入'; }
                        else msg = r.message || 'code ' + r.code;
                    } catch { msg = '响应解析失败'; }
                }
                log(task.name, ok ? 'OK' : 'FAIL:', msg);
                if (ok && env && env.id) enableEnv(token, env.id);
                cb(ok, msg);
            });
        });
    }

    // ======================
    // 主流程
    // ======================
    getToken(function (token) {
        if (!token) return;

        const results = [];
        let i = 0;
        (function next() {
            if (i >= tasks.length) {
                const allOk = results.every(r => r.ok);
                const lines = results.map(r => (r.ok ? '✅ ' : '❌ ') + r.name + '：' + r.msg).join('\n');
                finish(allOk, lines);
                return;
            }
            const task = tasks[i++];
            syncOne(token, task, function (ok, msg) {
                results.push({ name: task.name, ok: ok, msg: msg });
                next();
            });
        })();
    });

    function finish(success, detail) {
        const cur = loadState() || st;
        const acc = cur.accts[pinKey];
        if (success && acc) acc.synced = true;
        cur.act = Date.now();
        saveState(cur);

        if (success) {
            notify('SYNC_OK#' + pinKey, '✅ 同步成功', '账号: ' + pinKey, detail);
        } else {
            notify('SYNC_FAIL#' + pinKey, '⚠️ 同步失败', '账号: ' + pinKey,
                detail + '\n稍后自动重试');
        }
        $done({});
    }
}
