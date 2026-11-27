// ==========================================
// JD wskey + cookie 同步青龙（Surge http-request 脚本）
// 【规则】
// 1. 先抓到 wskey、再抓到 cookie，【两个都拿到】才同步一次
//    - 缺任何一个：静默等待，绝不同步，也不弹"仅同步 cookie"
// 2. 通知流程（每次打开 JD 一套，不重复）：
//    🚀 开始同步青龙 → 📥 获取到 WSKEY → 📥 获取到 Cookie
//    → ⏳ 开始同步到青龙 → ✅ 同步成功 / ⚠️ 同步失败
//    "开始"通知只在会话内弹一次（修掉截图里弹两次的竞态）
// 3. 每次新会话（距上次京东流量超过 SESSION_GAP_MS）清空缓存，
//    只抓本会话的全新值，绝不用旧缓存上传
// ==========================================

const QL_URL = 'https://www-al.r47308557.nyat.app:53505';
const QL_CLIENT_ID = 'Y57RsFPVBbz-';
const QL_CLIENT_SECRET = 'UmUwXTnVE0qM1_pLCRNCfvdA';

// 距上次京东流量超过这个毫秒数 → 视为重新打开 JD，开启全新会话
const SESSION_GAP_MS = 60 * 1000;

const DEBUG = true;

// ======================
// 存储 / 日志 / 通知
// ======================
const S = {
    get: k => { try { return $persistentStore.read(k); } catch { return null; } },
    set: (k, v) => { try { $persistentStore.write(String(v), k); } catch {} },
    del: k => { try { $persistentStore.write('', k); } catch {} }
};
const log = (...args) => { if (DEBUG) console.log('[JD]', ...args); };

function notify(title, subtitle, body) {
    $notification.post(title, subtitle || '', body || '');
    log('NOTIFY:', title);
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

    // ---------- 会话检测 ----------
    const now = Date.now();
    const lastAct = parseInt(S.get('JD_ACT') || '0');
    const isNewSession = now - lastAct > SESSION_GAP_MS;
    S.set('JD_ACT', now);

    if (isNewSession) {
        for (const k of ['JD_F_WSKEY', 'JD_F_WSKEY_PIN', 'JD_F_CK', 'JD_F_CK_PIN',
                         'JD_START_NOTIFIED', 'JD_SYNCED_SESS', 'JD_LAST_SYNC_TRY']) {
            S.del(k);
        }
        log('=== NEW SESSION, caches cleared ===');
    }

    // ---------- 无 pin：wskey 先暂存，等带 pin 的请求认领 ----------
    if (!pin) {
        if (wskey && S.get('JD_F_WSKEY') !== wskey) {
            ensureStartNotify();
            S.set('JD_F_WSKEY', wskey);
            S.set('JD_F_WSKEY_PIN', '');
            notify('📥 获取到 WSKEY', '账号待确认', '等待带 pin 的请求自动关联');
        }
        log('NO PIN, exit');
        $done({});
        return;
    }

    const pinKey = decode(pin);

    // ---------- 认领暂存的无主 wskey ----------
    if (!S.get('JD_F_WSKEY_PIN') && S.get('JD_F_WSKEY')) {
        log('Adopt orphan wskey for', pinKey);
        S.set('JD_F_WSKEY_PIN', pin);
    }

    // ---------- 抓取 wskey ----------
    if (wskey && S.get('JD_F_WSKEY') !== wskey) {
        ensureStartNotify();
        S.set('JD_F_WSKEY', wskey);
        S.set('JD_F_WSKEY_PIN', pin);
        notify('📥 获取到 WSKEY', '账号: ' + pinKey, '');
    }

    // ---------- 抓取 cookie ----------
    if (ptKey) {
        const ck = `pt_key=${ptKey};pt_pin=${pin};`;
        if (S.get('JD_F_CK') !== ck) {
            ensureStartNotify();
            S.set('JD_F_CK', ck);
            S.set('JD_F_CK_PIN', pin);
            notify('📥 获取到 Cookie', '账号: ' + pinKey, '');
        }
    }

    // ---------- 【核心规则】两个都拿到，才同步一次 ----------
    const freshWskey = S.get('JD_F_WSKEY');
    const freshCk    = S.get('JD_F_CK');

    if (!freshWskey || !freshCk) {
        log('Need BOTH wskey and cookie. have wskey:', !!freshWskey, '| have cookie:', !!freshCk, '| keep waiting');
        $done({});
        return;
    }

    // cookie 与当前账号一致才同步（多账号防串号）
    const ckPin = S.get('JD_F_CK_PIN') || '';
    if (ckPin !== pin && decode(ckPin) !== pinKey) {
        log('Fresh cookie belongs to another pin, skip');
        $done({});
        return;
    }

    // 本会话已同步过 → 不再重复
    if (S.get('JD_SYNCED_SESS') === '1') {
        log('Already synced this session');
        $done({});
        return;
    }

    // 同步节流：两次尝试至少间隔 8 秒
    if (now - parseInt(S.get('JD_LAST_SYNC_TRY') || '0') < 8000) {
        log('Sync throttle');
        $done({});
        return;
    }
    S.set('JD_LAST_SYNC_TRY', now);

    // ---------- 组装任务：只用本会话全新值 ----------
    const wkPin = S.get('JD_F_WSKEY_PIN') || pin;
    const tasks = [
        { name: 'JD_WSCK',   value: `pin=${wkPin};wskey=${freshWskey};` },
        { name: 'JD_COOKIE', value: freshCk }
    ];

    log('Both captured. Syncing:', tasks.map(t => t.name).join(' + '));
    notify('⏳ 开始同步到青龙', '账号: ' + pinKey, tasks.map(t => t.name).join(' + '));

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
        if (success) {
            S.set('JD_SYNCED_SESS', '1');   // 本会话已完成，不再重复
            notify('✅ 同步成功', '账号: ' + pinKey, detail);
        } else {
            notify('⚠️ 同步失败', '账号: ' + pinKey, detail);
        }
        $done({});
    }
}

// "开始"通知：每个会话只弹一次（先设标记再弹，防并发重复）
function ensureStartNotify() {
    if (S.get('JD_START_NOTIFIED') === '1') return;
    S.set('JD_START_NOTIFIED', '1');
    notify('🚀 开始同步青龙', '正在获取 wskey 和 cookie', '检测到京东流量，开始全新抓取');
}
