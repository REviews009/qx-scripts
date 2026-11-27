// ==========================================
// JD wskey + cookie 同步青龙（Surge http-request 脚本）
// 【流程播报版】
// 打开 JD 后按以下顺序弹通知：
//   🚀 开始同步青龙（正在获取 cookie 和 wskey）
//   📥 获取到 Cookie / 📥 获取到 WSKEY
//   ⏳ 开始同步到青龙
//   ✅ 同步成功  或  ⚠️ 无法连接青龙，同步失败
//
// 【全新抓取】每次"新会话"（距上次活动超过 SESSION_GAP 秒）：
//   - 清空所有本次缓存的 wskey/cookie，只抓本次会话的全新值
//   - 绝不回退使用旧的缓存值上传
//   - 每个会话只同步一次，避免一次打开 JD 弹几十条
// ==========================================

const QL_URL = 'https://www-al.r47308557.nyat.app:53505';
const QL_CLIENT_ID = 'Y57RsFPVBbz-';
const QL_CLIENT_SECRET = 'UmUwXTnVE0qM1_pLCRNCfvdA';

// 距上次活动超过这个毫秒数 → 视为"新打开了 JD"，开启全新会话
const SESSION_GAP_MS = 60 * 1000;
// 只有 cookie、迟迟等不到 wskey 时，超过这个时间就只同步 cookie
const WSKEY_WAIT_MS = 10 * 1000;

const DEBUG = true;

// ======================
// 存储 / 日志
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
    let pin   = pick('pin') || pick('pt_pin');
    let wskey = pick('wskey');
    let ptKey = pick('pt_key');

    log('pin:', pin ? 'YES' : 'NO',
        '| wskey:', wskey ? 'YES' : 'NO',
        '| pt_key:', ptKey ? 'YES' : 'NO');

    // ---------- 本请求没有任何可抓取的内容 ----------
    if (!wskey && !ptKey) {
        log('Nothing to capture');
        $done({});
        return;
    }

    const now = Date.now();

    // ---------- 会话检测：距上次活动超过 SESSION_GAP → 全新会话 ----------
    const lastAct = parseInt(S.get('JD_ACT') || '0');
    const isNewSession = now - lastAct > SESSION_GAP_MS;
    S.set('JD_ACT', now);

    if (isNewSession) {
        // 清空所有会话缓存（跨账号全清，保证全新抓取）
        for (const k of ['JD_F_WSKEY', 'JD_F_WSKEY_T', 'JD_F_WSKEY_PIN',
                         'JD_F_CK', 'JD_F_CK_T', 'JD_F_CK_PIN',
                         'JD_SYNCED_SESS', 'JD_LAST_SYNC_TRY']) {
            S.del(k);
        }
        log('=== NEW SESSION, caches cleared ===');
        notify('🚀 开始同步青龙', '正在获取 cookie 和 wskey', '检测到京东流量，开始全新抓取');
    }

    // ---------- 无 pin：wskey 先暂存，等带 pin 的请求认领 ----------
    if (!pin) {
        if (wskey) {
            if (S.get('JD_F_WSKEY') !== wskey) {
                S.set('JD_F_WSKEY', wskey);
                S.set('JD_F_WSKEY_T', now);
                S.set('JD_F_WSKEY_PIN', '');
                notify('📥 获取到 WSKEY', '账号待确认', '等待带 pin 的请求自动关联');
            }
        }
        log('NO PIN, exit');
        $done({});
        return;
    }

    const pinKey = decode(pin);

    // ---------- 认领无 pin 时暂存的 wskey ----------
    if (!S.get('JD_F_WSKEY_PIN') && S.get('JD_F_WSKEY') &&
        now - parseInt(S.get('JD_F_WSKEY_T') || '0') < SESSION_GAP_MS) {
        log('Adopt orphan wskey for', pinKey);
        S.set('JD_F_WSKEY_PIN', pin);
    }

    // ---------- 抓取（本会话全新值） ----------
    if (wskey) {
        if (S.get('JD_F_WSKEY') !== wskey) {
            S.set('JD_F_WSKEY', wskey);
            S.set('JD_F_WSKEY_T', now);
            S.set('JD_F_WSKEY_PIN', pin);
            notify('📥 获取到 WSKEY', '账号: ' + pinKey, '');
        }
    }

    if (ptKey) {
        const ck = `pt_key=${ptKey};pt_pin=${pin};`;
        if (S.get('JD_F_CK') !== ck) {
            S.set('JD_F_CK', ck);
            S.set('JD_F_CK_T', now);
            S.set('JD_F_CK_PIN', pin);
            notify('📥 获取到 Cookie', '账号: ' + pinKey, '');
        }
    }

    // ---------- 判断是否可以开始同步 ----------
    const freshWskey = S.get('JD_F_WSKEY');
    const freshCk    = S.get('JD_F_CK');

    if (!freshCk) {
        // 只有 wskey，还没抓到 cookie，继续等
        log('Have wskey, waiting for cookie');
        $done({});
        return;
    }

    // cookie 必须和当前账号一致才同步（多账号防串号）
    if (S.get('JD_F_CK_PIN') !== pin && decode(S.get('JD_F_CK_PIN') || '') !== pinKey) {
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

    // wskey 还没抓到：等 WSKEY_WAIT_MS，超时就只同步 cookie
    const ckTime = parseInt(S.get('JD_F_CK_T') || '0');
    const haveBoth = !!freshWskey;
    if (!haveBoth && now - ckTime < WSKEY_WAIT_MS) {
        log('Waiting a bit for wskey...');
        $done({});
        return;
    }

    // 同步节流：两次尝试至少间隔 8 秒（失败重试用）
    if (now - parseInt(S.get('JD_LAST_SYNC_TRY') || '0') < 8000) {
        log('Sync throttle');
        $done({});
        return;
    }
    S.set('JD_LAST_SYNC_TRY', now);

    // ---------- 组装任务：只用本会话全新值 ----------
    const tasks = [];
    if (haveBoth) {
        const wkPin = S.get('JD_F_WSKEY_PIN') || pin;
        tasks.push({ name: 'JD_WSCK', value: `pin=${wkPin};wskey=${freshWskey};` });
    }
    tasks.push({ name: 'JD_COOKIE', value: freshCk });

    log('Tasks:', tasks.map(t => t.name).join(' + '));
    notify('⏳ 开始同步到青龙', '账号: ' + pinKey,
        tasks.map(t => t.name).join(' + ') + (haveBoth ? '' : '（未抓到 wskey，仅同步 cookie）'));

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
        const wkPin = S.get('JD_F_WSKEY_PIN') || pin;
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
            // 标记本会话已同步，之后同会话内不再重复
            S.set('JD_SYNCED_SESS', '1');
            notify('✅ 同步成功', '账号: ' + pinKey, detail);
        } else {
            // 失败不标记，同会话内后续请求可重试（受 8 秒节流限制）
            notify('⚠️ 无法连接，同步失败', '账号: ' + pinKey, detail);
        }
        $done({});
    }
}
