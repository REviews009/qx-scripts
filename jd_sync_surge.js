// ==================================================================
// JD 完整 Cookie 同步青龙 (Surge http-request 脚本)
// 严格遵循 addasx233/JDOOOK README 「账号必填」规则：
//   1. 每个账号必须有自己的真实抓包，字段只认这个 pt_pin 自己请求里抓到的值
//   2. 缺任何一项就打印缺什么、弹一次通知并跳过，绝不用残缺数据写青龙
//   3. 禁止拿别的账号或脚本内置的值顶上 —— 本脚本没有任何 DEVICE_SEED
//   4. uuid 只认 32-40 位十六进制，密文(R4iSKK...)一律丢掉
//   5. d_brand / d_model 只认明文机型，密文丢掉
//   6. build 可从同一条抓包 UA 的 appBuild 补、clientVersion 可从 jdapp UA 补
//      (这是 README 允许的、来自本账号真实抓包的推导，不算"顶上")
//   7. 每账号缓存独立于 cache/accounts/<pt_pin>.json (Surge 里按 pin 隔离存储)
//   8. 优先 iPhone 抓的 Cookie
//   9. 每个同步环节在同一轮会话里只弹一次通知
//
// 【本版修复】wskey 一直是旧值的根因：
//   sh.jd.com/d 的 wskey 请求不带 pt_pin，只能先存 orphan 再等带 pin 的请求认领；
//   旧代码认领条件是 !a.wskey —— 只要缓存里有旧 wskey，新 wskey 就永远进不来。
//   本版改为按时间戳认领：本轮新抓到的 wskey 覆盖旧值，抓取时间记入 a.wskeyTs。
// ==================================================================

const QL_URL = 'https://www-al.r47308557.nyat.app:53505';
const QL_CLIENT_ID = 'Y57RsFPVBbz-';
const QL_CLIENT_SECRET = 'UmUwXTnVE0qM1_pLCRNCfvdA';

const DEBUG = true;
const SESSION_GAP_MS = 30 * 1000;      // 超过 30 秒无京东流量 → 新一轮会话
const NOTIFY_GAP_MS = 5000;            // 同类通知冷却
const MISS_NOTIFY_GAP_MS = 10 * 60 * 1000; // "缺字段"通知节流，避免刷屏
const RETRY_GAP_MS = 0;                // 同账号两次同步最小间隔

// 必填字段：内部名 -> README 抓包里的名字（用于打印提示）
const REQUIRED_LABELS = {
    pt_key: 'pt_key',
    pt_pin: 'pt_pin',
    ua: 'User-Agent',
    uuid: 'uuid',
    eid: 'x-api-eid-token',
    d_brand: 'd_brand',
    d_model: 'd_model',
    os_version: 'osVersion',
    build: 'build',
    client_version: 'clientVersion'
};

// ======================
// 基础工具
// ======================
const S = {
    get: k => { try { return $persistentStore.read(k); } catch { return null; } },
    set: (k, v) => { try { $persistentStore.write(String(v), k); } catch {} }
};
const log = (...a) => { if (DEBUG) console.log('[JD]', ...a); };

function notifyOnce(type, title, subtitle, body) {
    // 同一轮会话内，每个 type 只弹一次
    if (!st.notified) st.notified = {};
    if (st.notified[type]) { log('NOTIFY skip (session once):', type); return; }
    st.notified[type] = true;
    saveState(st);
    const key = 'JD_NT#' + type;
    const last = parseInt(S.get(key) || '0');
    if (Date.now() - last < NOTIFY_GAP_MS) { log('NOTIFY skip (cooldown):', type); return; }
    S.set(key, Date.now());
    $notification.post(title, subtitle || '', body || '');
    log('NOTIFY:', type, '|', title, '|', subtitle || '');
}

// "缺字段"提示：按账号 + 缺失集合去重，10 分钟内不重复弹
function notifyMissing(pinKey, missingLabels) {
    const key = 'JD_MISS#' + pinKey;
    const sig = missingLabels.join(',');
    const obj = (() => { try { return JSON.parse(S.get(key) || '{}'); } catch { return {}; } })();
    const now = Date.now();
    if (obj.sig === sig && now - (obj.t || 0) < MISS_NOTIFY_GAP_MS) {
        log('MISS skip (same missing set, throttled):', pinKey);
        return;
    }
    S.set(key, JSON.stringify({ sig: sig, t: now }));
    $notification.post(
        '⚠️ 抓包不全，已跳过',
        '账号: ' + pinKey,
        '缺失字段：' + missingLabels.join('、') + '\n请重新用 Stream 抓 api.m.jd.com 复制 cURL'
    );
    log('MISS NOTIFY:', pinKey, '|', missingLabels.join(','));
}

function safeDecode(s) {
    let v = String(s);
    try { v = decodeURIComponent(v); } catch {}
    try { v = decodeURIComponent(v); } catch {}
    return v;
}

// ======================
// 抓当前请求里的所有字段
// ======================
const headers = $request.headers || {};
const url = $request.url || '';
const body = typeof $request.body === 'string' ? $request.body : '';

function isJDRequest(u) {
    try {
        const host = String(u || '').split('/')[2] || '';
        return /(^|\.)jd\.com$/i.test(host) || /(^|\.)360buyimg\.com$/i.test(host);
    } catch { return false; }
}

function collectFields() {
    const map = {};

    function put(k, v, depth) {
        if (k === null || k === undefined || v === null || v === undefined) return;
        const key = String(k).trim().toLowerCase();
        const str = String(v).trim();
        if (!key || !str) return;
        if (!map[key]) map[key] = [];
        if (map[key].indexOf(str) < 0) map[key].push(str);

        const d = typeof depth === 'number' ? depth : 0;
        if (d > 3) return;
        const dec = safeDecode(str);
        if (dec !== str) put(key, dec, d + 1);
        if (/^[{[]/.test(dec)) {
            try { walk(JSON.parse(dec), d + 1); } catch {}
        }
    }

    function walk(obj, depth) {
        if (!obj || typeof obj !== 'object' || depth > 3) return;
        for (const k in obj) {
            const v = obj[k];
            if (v && typeof v === 'object') walk(v, depth + 1);
            else put(k, v, depth);
        }
    }

    function parseForm(s) {
        String(s).split('&').forEach(pair => {
            const i = pair.indexOf('=');
            if (i < 0) return;
            const k = safeDecode(pair.substring(0, i));
            const v = safeDecode(pair.substring(i + 1));
            put(k, v, 0);
        });
    }

    // headers：cookie 单独按 ; 拆开（Surge 里可能是一条合并串，也可能多个 cookie header）
    for (const k in headers) {
        const n = k.toLowerCase();
        const v = headers[k];
        if (n === 'cookie') {
            const arr = Array.isArray(v) ? v : [v];
            arr.forEach(c => String(c).split(';').forEach(seg => {
                const i = seg.indexOf('=');
                if (i > 0) put(seg.substring(0, i), seg.substring(i + 1), 0);
            }));
        } else {
            put(k, Array.isArray(v) ? v.join('; ') : v, 0);
        }
    }

    // body：form 或 JSON
    if (body) {
        const t = body.trim();
        let parsed = null;
        try { parsed = JSON.parse(t); } catch {}
        if (parsed && typeof parsed === 'object') walk(parsed, 0);
        else parseForm(t);
    }

    // URL query
    try {
        const q = String(url).split('?')[1] || '';
        if (q) parseForm(q);
    } catch {}

    return map;
}

function findVal(map, aliases, validator) {
    for (let i = 0; i < aliases.length; i++) {
        const arr = map[String(aliases[i]).toLowerCase()] || [];
        for (let j = 0; j < arr.length; j++) {
            const v = safeDecode(arr[j]);
            if (validator ? validator(v) : !!v) return v;
        }
    }
    return '';
}

// ======================
// 严格校验器（README 规则）
// ======================
function validUA(v) {
    return v.indexOf('jdapp;') === 0 &&
        /appBuild\/\d{5,8}/.test(v) &&
        v.indexOf('ep/') >= 0 &&
        /iPhone OS \d/.test(v);
}
function validUuid(v) { return /^[0-9a-fA-F]{32,40}$/.test(v); }   // 密文一律丢掉
function validEid(v) { return v.indexOf('jdd') === 0 && v.length >= 100 && v.length <= 400; }
function validBrand(v) { return v === 'iPhone' || v === 'apple'; }
function validModel(v) { return /^iPhone[\d,]+$/.test(v); }         // 明文机型，密文丢掉
function validOS(v) { return /^\d+(\.\d+){0,2}$/.test(v); }
function validBuild(v) { return /^\d{5,8}$/.test(v); }
function validClient(v) { return /^\d+(\.\d+){1,2}$/.test(v); }
function validScreen(v) { return /^\d+\*\d+$/.test(v); }
function validNum(v) { return /^-?\d+(\.\d+)?$/.test(v); }
function validWg(v) { return v.indexOf('jdd01') === 0 && v.length >= 100; }
function normArea(v) {
    const x = String(v).replace(/,/g, '_');
    return /^\d+(_\d+)+$/.test(x) ? x : '';
}

// 从本账号真实抓包里提取设备字段；抓不到就是空字符串，绝不用脚本值补
function extractDevice(map) {
    const ua = findVal(map, ['user-agent'], validUA);

    let build = findVal(map, ['build'], validBuild);
    let clientVersion = findVal(map, ['clientversion', 'clientVersion'], validClient);
    // README 允许：build / clientVersion 从本条真实抓包的 jdapp UA 推导
    if (ua) {
        if (!build) {
            const m = ua.match(/appBuild\/(\d{5,8})/);
            if (m && validBuild(m[1])) build = m[1];
        }
        if (!clientVersion) {
            const m = ua.match(/jdapp;iPhone;([\d.]+);/);
            if (m && validClient(m[1])) clientVersion = m[1];
        }
    }

    let osVersion = findVal(map, ['osversion', 'osVersion'], validOS);
    if (!osVersion && ua) {
        const m = ua.match(/CPU iPhone OS (\d+(?:_\d+)+) like/);
        if (m) osVersion = m[1].replace(/_/g, '.');
    }

    let d_brand = findVal(map, ['d_brand'], validBrand);
    if (d_brand === 'apple') d_brand = 'iPhone';

    // eid：README 抓包名 x-api-eid-token；京东 Cookie 里键名是 3AB9D23F7A4B3CSS
    const eid = findVal(map, ['x-api-eid-token', '3ab9d23f7a4b3css'], validEid);

    const uuid = findVal(map, ['uuid'], validUuid); // 只认 hex 明文

    return {
        ua: ua,
        uuid: uuid,
        eid: eid,
        d_brand: d_brand,
        d_model: findVal(map, ['d_model'], validModel),
        os_version: osVersion,
        build: build,
        client_version: clientVersion,
        // 以下为按脚本才需要 / 守护豆田定位，抓到就带上，抓不到不影响基础必填
        screen: findVal(map, ['screen'], validScreen),
        area: normArea(findVal(map, ['area', 'gps_area', 'un_area', 'lbsarea'], v => !!v)),
        longitude: findVal(map, ['lng', 'longitude'], validNum),
        latitude: findVal(map, ['lat', 'latitude'], validNum),
        unionId: findVal(map, ['unionid'], v => !!v),  // 快递小哥，不是 shareUnionId
        wg: findVal(map, ['wg-sdk-token', 'wgtoken'], validWg)
    };
}

// ======================
// 状态：按账号隔离（对应 cache/accounts/<pt_pin>.json）
// ======================
function loadState() {
    try {
        const st = JSON.parse(S.get('JD_STATE')) || null;
        if (!st) return null;
        if (!st.notified || typeof st.notified !== 'object') st.notified = {};
        if (!st.accs || typeof st.accs !== 'object') st.accs = {};
        return st;
    } catch { return null; }
}
function saveState(st) { S.set('JD_STATE', JSON.stringify(st)); }

function newAccount() {
    return { dev: {}, wskey: '', wskeyTs: 0, wskeyPin: '', ptKey: '', ptPin: '', synced: false, lastTry: 0 };
}
function normAccount(a) {
    if (!a || typeof a !== 'object') return newAccount();
    if (!a.dev || typeof a.dev !== 'object') a.dev = {};
    if (typeof a.wskey !== 'string') a.wskey = '';
    if (typeof a.wskeyTs !== 'number') a.wskeyTs = 0;
    if (typeof a.wskeyPin !== 'string') a.wskeyPin = '';
    if (typeof a.ptKey !== 'string') a.ptKey = '';
    if (typeof a.ptPin !== 'string') a.ptPin = '';
    if (typeof a.synced !== 'boolean') a.synced = false;
    if (typeof a.lastTry !== 'number') a.lastTry = 0;
    return a;
}

// 只把本账号本次真实抓到的值并入缓存；抓不到的不写，绝不吃旧值以外的东西
function updateAccount(a, map, now) {
    const ptKey = findVal(map, ['pt_key'], v => !!v);
    const ptPin = findVal(map, ['pt_pin'], v => !!v);
    const wskey = findVal(map, ['wskey'], v => !!v);
    const dev = extractDevice(map);

    if (ptKey && ptKey !== a.ptKey) { a.ptKey = ptKey; a.synced = false; }
    if (ptPin && safeDecode(ptPin) !== a.ptPin) { a.ptPin = safeDecode(ptPin); a.synced = false; }
    if (wskey && wskey !== a.wskey) { a.wskey = wskey; a.wskeyPin = a.ptPin || a.wskeyPin; a.wskeyTs = now; a.synced = false; }

    Object.keys(dev).forEach(k => {
        const v = dev[k];
        if (!v) return; // 抓不到就不动，保持本账号之前抓到的真实值
        if (k === 'd_brand' && a.dev.d_brand === 'iPhone' && v === 'apple') return;
        if (a.dev[k] !== v) { a.dev[k] = v; a.synced = false; }
    });
    return { ptKey: ptKey, ptPin: ptPin, wskey: wskey };
}

function missingFields(a) {
    const out = [];
    // 注意：账号结构里登录态用驼峰 ptKey/ptPin，设备字段在 a.dev 用下划线 key
    const loginVal = { pt_key: a.ptKey, pt_pin: a.ptPin };
    Object.keys(REQUIRED_LABELS).forEach(k => {
        if (k === 'pt_key' || k === 'pt_pin') {
            if (!loginVal[k]) out.push(REQUIRED_LABELS[k]);
        } else {
            if (!a.dev[k]) out.push(REQUIRED_LABELS[k]);
        }
    });
    return out;
}

function buildCookie(a) {
    const d = a.dev;
    const pairs = [
        ['pt_key', a.ptKey],
        ['pt_pin', a.ptPin],
        ['User-Agent', d.ua],
        ['uuid', d.uuid],
        ['x-api-eid-token', d.eid],
        ['d_brand', d.d_brand],
        ['d_model', d.d_model],
        ['osVersion', d.os_version],
        ['build', d.build],
        ['clientVersion', d.client_version]
    ];
    if (d.screen) pairs.push(['screen', d.screen]);
    if (d.area) pairs.push(['area', d.area]);
    if (d.longitude) pairs.push(['longitude', d.longitude]);
    if (d.latitude) pairs.push(['latitude', d.latitude]);
    if (d.wg) pairs.push(['wg-sdk-token', d.wg]);
    if (d.unionId) pairs.push(['unionId', d.unionId]);
    return pairs.filter(p => p[1]).map(p => p[0] + '=' + p[1]).join(';');
}

// ======================
// 主流程
// ======================
let st = null;
let pinKey = '';

function main() {
    if (!isJDRequest(url)) { log('SKIP non-JD:', url.substring(0, 70)); $done({}); return; }

    const map = collectFields();
    const hasAny = Object.keys(map).some(k =>
        ['pt_key', 'pt_pin', 'wskey', 'user-agent', 'uuid', 'x-api-eid-token', '3ab9d23f7a4b3css', 'd_model'].indexOf(k) >= 0);
    if (!hasAny) { $done({}); return; }

    const now = Date.now();
    st = loadState();
    if (!st) {
        st = { act: now, notified: {}, accs: {} };
    } else {
        const newSession = now - (st.act || 0) > SESSION_GAP_MS;
        if (newSession) {
            st.notified = {};
            Object.keys(st.accs).forEach(k => { st.accs[k].synced = false; });
            log('=== NEW SESSION ===');
        }
    }
    st.act = now;
    if (!st.accs) st.accs = {};

    // 账号身份只认 pt_pin（真实抓包里的登录态）
    const ptPinRaw = findVal(map, ['pt_pin'], v => !!v);
    if (!ptPinRaw) {
        // 没有 pt_pin 的请求只静默暂存 wskey，等带 pin 的请求认领（不算同步、不弹窗）
        const wskey = findVal(map, ['wskey'], v => !!v);
        if (wskey) {
            st.orphan = { wskey: wskey, t: now };
            saveState(st);
            log('No pt_pin, wskey stashed silently');
        }
        $done({});
        return;
    }
    pinKey = safeDecode(ptPinRaw);

    let a = st.accs[pinKey];
    if (!a) a = st.accs[pinKey] = newAccount();
    a = st.accs[pinKey] = normAccount(a);

    // 认领 10 分钟内的无主 wskey（仅 wskey，不涉及设备字段，不违反"真实抓包"）
    if (st.orphan && st.orphan.wskey && now - (st.orphan.t || 0) < 10 * 60 * 1000) {
        // 核心修复：旧版用 !a.wskey 认领，导致旧 wskey 永远挡住新 wskey。
        // 现在只要 orphan 是本轮新抓到的（时间比 a.wskeyTs 新）就覆盖旧值。
        if (st.orphan.wskey !== a.wskey && (st.orphan.t || 0) > (a.wskeyTs || 0)) {
            log('Adopt NEW wskey (overwrite old) for', pinKey);
            a.wskey = st.orphan.wskey;
            a.wskeyPin = pinKey;
            a.wskeyTs = st.orphan.t;
            a.synced = false;
            st.orphan = null;
            saveState(st);
        }
    }

    updateAccount(a, map, now);
    saveState(st);

    const missing = missingFields(a);

    // ★ README 核心：缺一项就打印缺什么并跳过，绝不用残缺数据写青龙
    if (missing.length > 0) {
        console.log('[JD] 账号 ' + pinKey + ' 抓包不全，跳过同步。缺失：' + missing.join('、'));
        notifyMissing(pinKey, missing);
        $done({});
        return;
    }

    // 防串号：pt_pin 必须与账号一致
    if (a.ptPin !== pinKey) { log('pt_pin mismatch, skip'); $done({}); return; }

    if (a.synced) { log('Already synced this session for', pinKey); $done({}); return; }
    if (now - (a.lastTry || 0) < RETRY_GAP_MS) { $done({}); return; }
    a.lastTry = now;
    saveState(st);

    const cookie = buildCookie(a);
    const tasks = [
        { name: 'JD_COOKIE', value: cookie }
    ];
    // wskey 有就顺便同步 JD_WSCK（wskey 换登录态用）；没有也不影响 JD_COOKIE
    if (a.wskey) {
        tasks.push({ name: 'JD_WSCK', value: 'pin=' + (a.wskeyPin || pinKey) + ';wskey=' + a.wskey + ';' });
    }

    log('BOTH/ALL captured. Syncing:', tasks.map(t => t.name).join(' + '), 'for', pinKey);
    notifyOnce('SYNC_GO', '⏳ 开始同步到青龙', '账号: ' + pinKey,
        '已抓齐 WSKEY + 完整 Cookie（10 项必填全），正在写入青龙…');

    const syncStart = Date.now();
    getToken(function (token) {
        if (!token) return;
        const results = [];
        let i = 0;
        (function next() {
            if (i >= tasks.length) {
                finish(results.every(r => r.ok),
                    results.map(r => (r.ok ? '✅ ' : '❌ ') + r.name + '：' + r.msg).join('\n'));
                return;
            }
            const task = tasks[i++];
            syncOne(token, task, function (ok, msg) {
                results.push({ name: task.name, ok: ok, msg: msg });
                next();
            });
        })();
    });

    function getToken(cb, retries) {
        const n = typeof retries === 'number' ? retries : 0;
        const MAX = 2;
        const u = QL_URL + '/open/auth/token?client_id=' + encodeURIComponent(QL_CLIENT_ID) +
                  '&client_secret=' + encodeURIComponent(QL_CLIENT_SECRET);
        $httpClient.get(u, function (err, res, respBody) {
            let token = null, reason = '';
            if (err) reason = err.message || String(err);
            else {
                try {
                    const j = JSON.parse(respBody);
                    token = (j.data && j.data.token) || null;
                    if (!token) reason = j.message || 'no token';
                } catch { reason = '响应解析失败'; }
            }
            if (token) { log('Token OK'); cb(token); return; }
            if (n < MAX) {
                log('Token failed:', reason, '| retry', n + 1);
                setTimeout(() => getToken(cb, n + 1), 1000);
            } else {
                finish(false, '无法连接青龙：' + reason);
            }
        });
    }

    function findEnv(token, name, cb) {
        const pins = [pinKey, a.ptPin].filter(p => p);
        const u = QL_URL + '/open/envs?searchValue=' + encodeURIComponent(name) + '&t=' + Date.now();
        $httpClient.get({ url: u, headers: { Authorization: 'Bearer ' + token } }, function (err, res, respBody) {
            if (err || !respBody) { cb(null); return; }
            try {
                const list = JSON.parse(respBody).data || [];
                const env = list.find(x =>
                    x.name === name && x.value &&
                    (pins.some(p => x.value.indexOf(p) >= 0) || String(x.remarks || '').indexOf(pinKey) >= 0));
                log('ENV', name, env ? 'FOUND id:' + env.id : 'NEW');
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

    function syncOne(token, task, cb) {
        findEnv(token, task.name, function (env) {
            const reqHeaders = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
            const commonBody = { name: task.name, value: task.value, remarks: pinKey };
            const doReq = done => {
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
            doReq(function (err, res, respBody) {
                let ok = false, msg = '';
                if (err || !respBody) msg = '网络错误';
                else {
                    try {
                        const r = JSON.parse(respBody);
                        if (r.code === 200) { ok = true; msg = env ? '更新成功' : '首次写入'; }
                        else msg = r.message || 'code ' + r.code;
                    } catch { msg = '响应解析失败'; }
                }
                log(task.name, ok ? 'OK' : 'FAIL', msg);
                if (ok && env && env.id) enableEnv(token, env.id);
                cb(ok, msg);
            });
        });
    }

    function finish(success, detail) {
        const elapsed = Math.max(1, Math.round((Date.now() - syncStart) / 1000));
        const cur = loadState() || st;
        const acc = cur.accs[pinKey];
        if (success && acc) acc.synced = true;
        cur.act = Date.now();
        saveState(cur);
        if (success) {
            const wsTail = a.wskey ? a.wskey.slice(-8) : '(无)';
            notifyOnce('SYNC_OK', '✅ 同步完成', '耗时 ' + elapsed + ' 秒 · 账号: ' + pinKey,
                detail + '\n本次 WSKEY 尾号：' + wsTail + '（可对比青龙里的是否一致）');
        } else {
            notifyOnce('SYNC_FAIL', '⚠️ 同步未完成', '耗时 ' + elapsed + ' 秒 · 账号: ' + pinKey,
                detail + '\n稍后重新打开京东 App 会再试一次。');
        }
        $done({});
    }
}

// 入口
if (!isJDRequest(url) && !body && !headers) {
    log('NO JD REQUEST');
    $done({});
} else {
    try {
        main();
    } catch (e) {
        const msg = (e && e.message) ? e.message : String(e);
        log('FATAL:', msg);
        try { $notification.post('⚠️ JD同步脚本出错', '请截图反馈', msg); } catch {}
        $done({});
    }
}
