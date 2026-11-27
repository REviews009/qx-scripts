// ==========================================
// JD wskey + cookie 同步青龙（Surge http-request 脚本）
// 【设计目标】
//   每次重新打开 JD = 一轮完整流程：
//   🚀 开始同步青龙 → 📥 获取到 WSKEY → 📥 获取到 Cookie
//   → ⏳ 开始同步到青龙 → ✅ 同步成功 / ⚠️ 同步失败
//
// 【核心规则】
//   1. 必须【先拿到 wskey、再拿到 cookie】，两个都到手才同步，
//      缺任何一个只静默等待（10 秒后提示一次"仍在等待 wskey"）
//   2. 每次新会话（距上次京东流量超过 30 秒）自动清空缓存，
//      从头抓全新值，绝不使用旧缓存上传
//   3. 同一个会话内如果 wskey 或 cookie 的值发生变化（重新登录），
//      该账号解锁，允许再同步一次
//   4. 每个账号每个会话只同步一次，绝不刷屏
//   5. 所有通知按"类型+账号"做 5 秒冷却，并发请求竞态不会造成重复弹窗
//   6. 多账号支持：wskey/cookie 各自记录所属 pin，账号不串
// ==========================================

const QL_URL = 'https://www-al.r47308557.nyat.app:53505';
const QL_CLIENT_ID = 'Y57RsFPVBbz-';
const QL_CLIENT_SECRET = 'UmUwXTnVE0qM1_pLCRNCfvdA';

const SESSION_GAP_MS  = 30 * 1000;   // 超过 30 秒没有京东流量 → 下次算新会话
const WSKEY_WAIT_MS   = 10 * 1000;   // 只有 cookie 时，10 秒后提示一次仍在等 wskey
const RETRY_GAP_MS    = 8 * 1000;    // 同一账号两次同步尝试至少间隔（失败重试用）
const NOTIFY_GAP_MS   = 5000;        // 同类通知最小间隔（防并发重复弹窗）

const DEBUG = true;

// ======================
// 存储 / 日志 / 通知
// ======================
const S = {
    get: k => { try { return $persistentStore.read(k); } catch { return null; } },
    set: (k, v) => { try { $persistentStore.write(String(v), k); } catch {} }
};
const log = (...args) => { if (DEBUG) console.log('[JD]', ...args); };

// 通知：按 "类型#账号" 冷却，杜绝并发竞态导致的重复弹窗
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
// 状态（单一 JSON blob，会话化）
// st = {
//   act: 最后活动时间,
//   started: 本会话是否已弹"开始",
//   waitNotified: 本会话是否已提示"等待 wskey",
//   orphan: { wskey, t } 无 pin 的暂存 wskey,
//   accts: { pinKey: { wskey, wskeyPin, ck, ckPin, ckTime,
//                      wkNotified, ckNotified, synced, lastTry } }
// }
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

    // ---------- 会话判断：超过 SESSION_GAP_MS → 全新会话，清空重来 ----------
    if (!st || now - (st.act || 0) > SESSION_GAP_MS) {
        st = { act: now, started: false, waitNotified: false, orphan: null, accts: {} };
        log('=== NEW SESSION, all caches cleared ===');
    }
    st.act = now;

    // ---------- 无 pin：wskey 先暂存，等带 pin 的请求认领 ----------
    if (!pin) {
        if (wskey) {
            ensureStartNotify(st);
            if (!st.orphan || st.orphan.wskey !== wskey) {
                st.orphan = { wskey: wskey, t: now };
                saveState(st);
                notify('GOT_WSKEY#?', '📥 获取到 WSKEY', '账号待确认', '等待带 pin 的请求自动关联');
            }
        }
        saveState(st);
        log('NO PIN, exit');
        $done({});
        return;
    }

    const pinKey = decode(pin);
    let a = st.accts[pinKey];
    if (!a) {
        a = st.accts[pinKey] = {
            wskey: '', wskeyPin: '', ck: '', ckPin: '', ckTime: 0,
            wkNotified: false, ckNotified: false, synced: false, lastTry: 0
        };
    }

    // ---------- 认领无主 wskey（10 分钟内有效） ----------
    if (!a.wskey && st.orphan && st.orphan.wskey && now - st.orphan.t < 10 * 60 * 1000) {
        log('Adopt orphan wskey for', pinKey);
        a.wskey = st.orphan.wskey;
        a.wskeyPin = pin;
        st.orphan = null;
    }

    // ---------- 抓取 wskey ----------
    if (wskey && a.wskey !== wskey) {
        ensureStartNotify(st);
        const isFirst = !a.wskey;
        a.wskey = wskey;
        a.wskeyPin = pin;
        if (isFirst) {
            if (!a.wkNotified) {
                a.wkNotified = true;
                notify('GOT_WSKEY#' + pinKey, '📥 获取到 WSKEY', '账号: ' + pinKey, '');
            }
        } else {
            // 会话内值变化（重新登录）→ 解锁允许再同步
            a.synced = false;
            notify('GOT_WSKEY#' + pinKey, '📥 WSKEY 已更新', '账号: ' + pinKey, '将使用新值重新同步');
        }
    }

    // ---------- 抓取 cookie ----------
    if (ptKey) {
        const ck = `pt_key=${ptKey};pt_pin=${pin};`;
        if (a.ck !== ck) {
            ensureStartNotify(st);
            const isFirst = !a.ck;
            a.ck = ck;
            a.ckPin = pin;
            a.ckTime = now;
            if (isFirst) {
                if (!a.ckNotified) {
                    a.ckNotified = true;
                    notify('GOT_CK#' + pinKey, '📥 获取到 Cookie', '账号: ' + pinKey, '');
                }
            } else {
                a.synced = false;
                notify('GOT_CK#' + pinKey, '📥 Cookie 已更新', '账号: ' + pinKey, '将使用新值重新同步');
            }
        }
    }

    // ---------- 只有 cookie、还没等到 wskey：提示一次，继续等 ----------
    if (a.ck && !a.wskey && !st.waitNotified && now - a.ckTime > WSKEY_WAIT_MS) {
        st.waitNotified = true;
        saveState(st);
        notify('WAIT#' + pinKey, '⌛ 仍在等待 WSKEY', '账号: ' + pinKey,
            '已获取 Cookie，拿到 WSKEY 后自动同步');
        $done({});
        return;
    }

    // ---------- 【硬性条件】wskey + cookie 都到手才同步 ----------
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

    // 本会话该账号已同步过（且值没变化）→ 静默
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
    notify('SYNC_GO#' + pinKey, '⏳ 开始同步到青龙', '账号: ' + pinKey,
        tasks.map(t => t.name).join(' + '));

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
        if (!token) return;   // finish 已在 getToken 内调用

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
        // 重新取最新状态再写，避免覆盖并发请求的抓取结果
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

// "开始"通知：每会话一次；先写标记并落盘再弹，配合通知冷却防并发重复
function ensureStartNotify(st) {
    if (st.started) return;
    st.started = true;
    saveState(st);
    notify('START', '🚀 开始同步青龙', '正在获取 wskey 和 cookie', '检测到京东流量，开始全新抓取');
}
