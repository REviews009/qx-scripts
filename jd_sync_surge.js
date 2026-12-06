// JD 完整 Cookie 同步青龙（Surge http-request）
// 抓到什么就写什么：所有抓到的字段全部写进 JD_COOKIE，抓齐登录态就同步并提示成功。
// 没有"抓包不全"通知，不挑字段、不丢数据。

const QL_URL = 'https://www-al.r47308557.nyat.app:53505';
const QL_CLIENT_ID = 'Y57RsFPVBbz-';
const QL_CLIENT_SECRET = 'UmUwXTnVE0qM1_pLCRNCfvdA';

const SESSION_GAP_MS = 30 * 1000;
const NOTIFY_GAP_MS = 5000;
const DEBUG = true;

const headers = $request.headers || {};
const url = $request.url || '';
const body = typeof $request.body === 'string' ? $request.body : '';

// 全部字段：Cookie键名 -> 抓取别名（都按小写比对）
const FIELDS = [
    ['pt_key',          ['pt_key']],
    ['pt_pin',          ['pt_pin']],
    ['User-Agent',      ['user-agent']],
    ['x-api-eid-token', ['x-api-eid-token', '3ab9d23f7a4b3css']],
    ['uuid',            ['uuid']],
    ['openudid',        ['openudid']],
    ['d_brand',         ['d_brand']],
    ['d_model',         ['d_model']],
    ['osVersion',       ['osversion']],
    ['build',           ['build']],
    ['clientVersion',   ['clientversion']],
    ['screen',          ['screen']],
    ['area',            ['area']],
    ['longitude',       ['longitude', 'lng']],
    ['latitude',        ['latitude', 'lat']],
    ['unionId',         ['unionid']],
    ['wg-sdk-token',    ['wg-sdk-token', 'wgsdktoken']]
];

const S = {
    get: k => { try { return $persistentStore.read(k); } catch { return null; } },
    set: (k, v) => { try { $persistentStore.write(String(v), k); } catch {} }
};
const log = (...a) => { if (DEBUG) console.log('[JD]', ...a); };

function decode(s) {
    let v = String(s);
    try { v = decodeURIComponent(v); } catch {}
    try { v = decodeURIComponent(v); } catch {}
    return v;
}
function notify(type, title, sub, msg) {
    const key = 'JD_NT#' + type;
    const last = parseInt(S.get(key) || '0');
    if (Date.now() - last < NOTIFY_GAP_MS) { log('notify skip', type); return; }
    S.set(key, Date.now());
    $notification.post(title, sub || '', msg || '');
    log('notify', type, '|', title);
}
function isJD(u) {
    try {
        const h = String(u || '').split('/')[2] || '';
        return /(^|\.)jd\.com$/i.test(h) || /(^|\.)360buyimg\.com$/i.test(h);
    } catch { return false; }
}

// 把当前请求里所有来源的字段收集成 map（小写键 -> 值数组）
function collect() {
    const map = {};
    function put(k, v) {
        if (k === null || k === undefined || v === null || v === undefined) return;
        const key = String(k).trim().toLowerCase();
        const val = String(v).trim();
        if (!key || !val) return;
        if (!map[key]) map[key] = [];
        if (map[key].indexOf(val) < 0) map[key].push(val);
    }
    // headers：cookie 按 ; 拆，其它整条作为值
    for (const k in headers) {
        const n = k.toLowerCase(), v = headers[k];
        if (n === 'cookie') {
            const arr = Array.isArray(v) ? v : [v];
            arr.forEach(c => String(c).split(';').forEach(seg => {
                const i = seg.indexOf('=');
                if (i > 0) put(seg.substring(0, i), seg.substring(i + 1));
            }));
        } else {
            put(k, Array.isArray(v) ? v.join('; ') : v);
        }
    }
    // body：form 或 JSON
    if (body) {
        const t = body.trim();
        let j = null;
        try { j = JSON.parse(t); } catch {}
        if (j && typeof j === 'object') {
            for (const k in j) { const v = j[k]; if (typeof v !== 'object') put(k, v); }
        } else {
            t.split('&').forEach(p => {
                const i = p.indexOf('=');
                if (i > 0) put(decode(p.substring(0, i)), decode(p.substring(i + 1)));
            });
        }
    }
    // url query
    try {
        const q = String(url).split('?')[1] || '';
        if (q) q.split('&').forEach(p => {
            const i = p.indexOf('=');
            if (i > 0) put(decode(p.substring(0, i)), decode(p.substring(i + 1)));
        });
    } catch {}
    return map;
}

function val(map, aliases) {
    for (const a of aliases) {
        const arr = map[String(a).toLowerCase()] || [];
        if (arr.length) return decode(arr[0]);
    }
    return '';
}

// 从 UA 推导（README 允许，来自本账号真实抓包）
function deriveUA(fields) {
    const ua = fields['User-Agent'] || '';
    if (!ua) return;
    if (!fields['build'] && ua.indexOf('appBuild/') >= 0) {
        const m = ua.match(/appBuild\/(\d{5,8})/); if (m) fields['build'] = m[1];
    }
    if (!fields['clientVersion'] && ua.indexOf('jdapp;iPhone;') === 0) {
        const m = ua.match(/jdapp;iPhone;([\d.]+);/); if (m) fields['clientVersion'] = m[1];
    }
    if (!fields['osVersion']) {
        const m = ua.match(/CPU iPhone OS (\d+(?:_\d+)+) like/); if (m) fields['osVersion'] = m[1].replace(/_/g, '.');
    }
    if (!fields['d_brand'] && ua.indexOf('jdapp;iPhone;') === 0) fields['d_brand'] = 'iPhone';
}

function loadState() {
    try {
        const st = JSON.parse(S.get('JD_STATE')) || null;
        if (!st) return null;
        if (!st.accts || typeof st.accts !== 'object') st.accts = {};
        if (!st.notified || typeof st.notified !== 'object') st.notified = {};
        return st;
    } catch { return null; }
}
function saveState(st) { S.set('JD_STATE', JSON.stringify(st)); }

// 从青龙里本账号已有的完整 JD_COOKIE 解析字段（只补缺，不覆盖新抓到的）
function parseExisting(str) {
    const out = {};
    if (!str) return out;
    const pm = str.match(/pt_pin=([^;]+)/);
    if (pm && decode(pm[1]) !== pinKey) return out;
    // User-Agent 到下一个"字段名="之前
    const ua = str.match(/User-Agent=([\s\S]*?);(?=(?:[A-Za-z][\w-]*)=)/);
    if (ua) out['User-Agent'] = decode(ua[1]);
    FIELDS.forEach(([key, aliases]) => {
        if (key === 'User-Agent' || key === 'pt_pin' || key === 'pt_key') return;
        const re = new RegExp('(?:^|;)' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '=([^;]+)');
        const m = str.match(re);
        if (m && m[1]) out[key] = decode(m[1]);
    });
    return out;
}

// 组装 Cookie：所有有值的字段都写进去
function buildCookie(f) {
    const pairs = [];
    FIELDS.forEach(([key]) => {
        const v = f[key];
        if (!v) return;
        if (key === 'openudid' && f['uuid'] && v === f['uuid']) return; // openudid==uuid 时省略
        pairs.push(key + '=' + v);
    });
    return pairs.join(';');
}

let st = null, pinKey = '';

function main() {
    if (!isJD(url)) { $done({}); return; }
    const map = collect();
    const wskey = val(map, ['wskey']);
    const pin = val(map, ['pt_pin']) || val(map, ['pin']);
    const ptKey = val(map, ['pt_key']);
    if (!wskey && !ptKey && !pin) { $done({}); return; }

    const now = Date.now();
    st = loadState();
    if (!st || now - (st.act || 0) > SESSION_GAP_MS) {
        st = { act: now, notified: {}, orphan: null, accts: {} };
        log('=== NEW SESSION ===');
    }
    st.act = now;

    // 无 pin：wskey 暂存（静默），等带 pin 的请求认领
    if (!pin) {
        if (wskey && (!st.orphan || st.orphan.wskey !== wskey)) st.orphan = { wskey, t: now };
        saveState(st);
        $done({}); return;
    }
    pinKey = decode(pin);
    let a = st.accts[pinKey];
    if (!a) a = st.accts[pinKey] = { wskey: '', wskeyTs: 0, f: {}, synced: false, lastTry: 0 };

    // 认领新抓到的无主 wskey（新值覆盖旧值）
    if (st.orphan && st.orphan.wskey && now - (st.orphan.t || 0) < 10 * 60 * 1000) {
        if (st.orphan.wskey !== a.wskey && (st.orphan.t || 0) > (a.wskeyTs || 0)) {
            a.wskey = st.orphan.wskey; a.wskeyTs = st.orphan.t; a.synced = false;
            st.orphan = null; log('adopt new wskey');
        }
    }
    if (wskey && wskey !== a.wskey) { a.wskey = wskey; a.wskeyTs = now; a.synced = false; log('catch wskey'); }

    // 一个一个抓字段：抓到就存，抓不到保持已有值
    FIELDS.forEach(([key, aliases]) => {
        const v = val(map, aliases);
        if (v && a.f[key] !== v) { a.f[key] = v; a.synced = false; log('catch', key); }
    });
    deriveUA(a.f);
    saveState(st);

    // 只等登录态（wskey + pt_key + pt_pin），设备字段有多少写多少，绝不以缺字段为由跳过
    if (!a.wskey || !a.f['pt_key'] || !a.f['pt_pin']) {
        log('waiting login (silent): wskey', !!a.wskey, 'pt_key', !!a.f['pt_key'], 'pt_pin', !!a.f['pt_pin']);
        $done({}); return;
    }
    if (a.f['pt_pin'] !== pinKey) { $done({}); return; }
    if (a.synced) { log('already synced this session'); $done({}); return; }

    a.lastTry = now; saveState(st);

    getToken(token => {
        // 抓不到的设备字段，从本账号青龙已有完整 Cookie 补（只补缺）
        fetchExisting(token, existing => {
            const ex = parseExisting(existing);
            Object.keys(ex).forEach(k => { if (!a.f[k] && ex[k]) a.f[k] = ex[k]; });
            deriveUA(a.f);
            saveState(st);

            const cookie = buildCookie(a.f);
            const tasks = [
                { name: 'JD_COOKIE', value: cookie },
                { name: 'JD_WSCK', value: 'pin=' + pinKey + ';wskey=' + a.wskey + ';' }
            ];
            log('SYNC fields:', Object.keys(a.f).length, 'cookie len:', cookie.length);
            notify('SYNC_GO#' + pinKey, '⏳ 开始同步到青龙', '账号: ' + pinKey, '正在写入青龙…');

            const results = [];
            let i = 0;
            (function next() {
                if (i >= tasks.length) {
                    const ok = results.every(r => r.ok);
                    const detail = results.map(r => (r.ok ? '✅ ' : '❌ ') + r.name).join('  ');
                    finish(ok, detail);
                    return;
                }
                const t = tasks[i++];
                syncOne(token, t, (o, m) => { results.push({ name: t.name, ok: o }); next(); });
            })();
        });
    });

    function getToken(cb, n) {
        n = n || 0;
        const u = QL_URL + '/open/auth/token?client_id=' + encodeURIComponent(QL_CLIENT_ID) + '&client_secret=' + encodeURIComponent(QL_CLIENT_SECRET);
        $httpClient.get(u, (err, res, rb) => {
            let token = null;
            if (!err) { try { token = (JSON.parse(rb).data || {}).token || null; } catch {} }
            if (token) { cb(token); return; }
            if (n < 2) setTimeout(() => getToken(cb, n + 1), 1000);
            else { notify('SYNC_FAIL#' + pinKey, '⚠️ 同步失败', '账号: ' + pinKey, '连不上青龙'); $done({}); }
        });
    }
    function fetchExisting(token, cb) {
        const u = QL_URL + '/open/envs?searchValue=JD_COOKIE&t=' + Date.now();
        $httpClient.get({ url: u, headers: { Authorization: 'Bearer ' + token } }, (err, res, rb) => {
            if (err || !rb) { cb(''); return; }
            try {
                const list = JSON.parse(rb).data || [];
                const env = list.find(x => x.name === 'JD_COOKIE' && x.value &&
                    (x.value.indexOf(pinKey) >= 0 || String(x.remarks || '').indexOf(pinKey) >= 0));
                cb(env ? env.value : '');
            } catch { cb(''); }
        });
    }
    function findEnv(token, name, cb) {
        const u = QL_URL + '/open/envs?searchValue=' + encodeURIComponent(name) + '&t=' + Date.now();
        $httpClient.get({ url: u, headers: { Authorization: 'Bearer ' + token } }, (err, res, rb) => {
            if (err || !rb) { cb(null); return; }
            try {
                const list = JSON.parse(rb).data || [];
                cb(list.find(x => x.name === name && x.value &&
                    (x.value.indexOf(pinKey) >= 0 || String(x.remarks || '').indexOf(pinKey) >= 0)) || null);
            } catch { cb(null); }
        });
    }
    function syncOne(token, task, cb) {
        findEnv(token, task.name, env => {
            const h = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
            const b = { name: task.name, value: task.value, remarks: pinKey };
            const done = (err, res, rb) => {
                let ok = false;
                if (!err && rb) { try { ok = JSON.parse(rb).code === 200; } catch {} }
                if (ok && env && env.id) $httpClient.put({ url: QL_URL + '/open/envs/enable?t=' + Date.now(), headers: h, body: JSON.stringify([env.id]) }, () => {});
                cb(ok);
            };
            if (env && env.id) $httpClient.put({ url: QL_URL + '/open/envs?t=' + Date.now(), headers: h, body: JSON.stringify(Object.assign({ id: env.id }, b)) }, done);
            else $httpClient.post({ url: QL_URL + '/open/envs?t=' + Date.now(), headers: h, body: JSON.stringify([b]) }, done);
        });
    }
    function finish(ok, detail) {
        const cur = loadState() || st;
        if (!cur.accts) cur.accts = {};
        const acc = cur.accts[pinKey];
        if (ok && acc) acc.synced = true;
        cur.act = Date.now();
        saveState(cur);
        if (ok) notify('SYNC_OK#' + pinKey, '✅ 同步成功', '账号: ' + pinKey, detail);
        else notify('SYNC_FAIL#' + pinKey, '⚠️ 同步失败', '账号: ' + pinKey, detail);
        $done({});
    }
}

if (!isJD(url) && !body && !headers) { $done({}); }
else {
    try { main(); }
    catch (e) {
        const msg = (e && e.message) ? e.message : String(e);
        log('FATAL:', msg);
        try { $notification.post('⚠️ JD同步脚本出错', '请截图反馈', msg); } catch {}
        $done({});
    }
}
