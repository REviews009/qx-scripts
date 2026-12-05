// ==========================================
// JD wskey + 完整 JD_COOKIE 同步青龙（Surge http-request 脚本）
// 适配 addasx233/JDOOOK：JD_COOKIE 必须包含设备信息
//
// 规则：
// 1. wskey + pt_key/pt_pin 两个都到手才同步
// 2. 设备信息按账号缓存，跨会话保留；变更时自动解锁重新同步
// 3. 每次抓到完整 JD 信息就同步一次；同一轮会话里每个环节只弹一次
// 4. 同步 JD_WSCK 与完整版 JD_COOKIE
// ==========================================

const QL_URL = 'https://www-al.r47308557.nyat.app:53505';
const QL_CLIENT_ID = 'Y57RsFPVBbz-';
const QL_CLIENT_SECRET = 'UmUwXTnVE0qM1_pLCRNCfvdA';

const SESSION_GAP_MS = 30 * 1000;
const WSKEY_WAIT_MS = 10 * 1000;
const RETRY_GAP_MS = 0;
const NOTIFY_GAP_MS = 5000;
const ORPHAN_TTL_MS = 10 * 60 * 1000;

const DEBUG = true;

// Surge 当前请求
const headers = $request.headers || {};
const url = $request.url || '';
const body = typeof $request.body === 'string' ? $request.body : '';
const cookie = getHeader('Cookie');

// JDOOOK 领券中心等脚本需要的核心设备字段
const REQUIRED_DEVICE_LABELS = {
    ua: 'User-Agent',
    uuid: 'uuid',
    eid: 'x-api-eid-token',
    d_brand: 'd_brand',
    d_model: 'd_model',
    osVersion: 'osVersion',
    build: 'build',
    clientVersion: 'clientVersion'
};

// ======================
// 基础工具
// ======================
const S = {
    get: k => { try { return $persistentStore.read(k); } catch { return null; } },
    set: (k, v) => { try { $persistentStore.write(String(v), k); } catch {} }
};
const log = (...args) => { if (DEBUG) console.log('[JD]', ...args); };

function safeDecode(s) {
    try { return decodeURIComponent(String(s)); } catch { return String(s); }
}
function decodeForm(s) {
    try { return decodeURIComponent(String(s).replace(/\+/g, ' ')); } catch { return String(s); }
}
function notify(type, title, subtitle, body, force) {
    const key = 'JD_NT#' + type;
    const last = parseInt(S.get(key) || '0');
    if (!force && Date.now() - last < NOTIFY_GAP_MS) {
        log('NOTIFY skip (cooldown):', type);
        return;
    }
    S.set(key, Date.now());
    $notification.post(title, subtitle || '', body || '');
    log('NOTIFY:', type, '|', title, '|', subtitle || '');
}

// ======================
// 抓取当前请求里的所有字段
// ======================
function getHeader(name) {
    for (const k in headers) {
        if (k.toLowerCase() === name.toLowerCase()) {
            const v = headers[k];
            return Array.isArray(v) ? v.join('; ') : String(v);
        }
    }
    return '';
}

function isJDRequest(u) {
    try {
        const s = String(u || '');
        const host = s.split('/')[2] || '';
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
        if (d > 2) return;

        const dec = safeDecode(str);
        if (dec !== str) put(key, dec, d + 1);

        if (/^[{[]/.test(dec)) {
            try { walk(JSON.parse(dec), d + 1); } catch {}
        }
    }

    function walk(obj, depth) {
        if (!obj || typeof obj !== 'object' || depth > 2) return;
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
            put(decodeForm(pair.substring(0, i)), decodeForm(pair.substring(i + 1)), 0);
        });
    }

    for (const k in headers) put(k, headers[k], 0);

    const cookie = getHeader('Cookie');
    cookie.split(';').forEach(part => {
        const i = part.indexOf('=');
        if (i < 0) return;
        put(part.substring(0, i), part.substring(i + 1), 0);
    });

    if (body) {
        const t = body.trim();
        let parsed = null;
        try { parsed = JSON.parse(t); } catch {}
        if (parsed && typeof parsed === 'object') walk(parsed, 0);
        else parseForm(t);
    }

    try {
        const q = String(url).split('?')[1] || '';
        if (q) parseForm(q);
    } catch {}

    return map;
}

function findVal(map, aliases, validator) {
    for (let i = 0; i < aliases.length; i++) {
        const key = String(aliases[i]).toLowerCase();
        const arr = map[key] || [];
        for (let j = 0; j < arr.length; j++) {
            const v = safeDecode(arr[j]);
            if (validator ? validator(v) : !!v) return v;
        }
    }
    return '';
}

function validUA(v) {
    return v.indexOf('jdapp;') === 0 && /appBuild\/\d{5,8}/.test(v) && v.indexOf('ep/') >= 0;
}
function validHex(v) { return /^[0-9a-fA-F]{32,40}$/.test(v); }
// 京东 sh.jd.com 启动请求里的 uuid 是加密串（如 hjudwgohxzVu96krv/T6Hg==），
// 不能用纯 hex 校验，否则会把抓到的 uuid 全部丢掉，导致永远"等待设备信息"
function validUuid(v) {
    return validHex(v) || (/^[A-Za-z0-9+/]{16,64}={0,2}$/.test(v) && v.indexOf('==') >= 0);
}
function validEid(v) { return v.indexOf('jdd') === 0 && v.length >= 100 && v.length <= 400; }
function validModel(v) { return /^iPhone[\d,]+$/.test(v); }
function validOS(v) { return /^\d+(\.\d+)?$/.test(v); }
function validBuild(v) { return /^\d{5,8}$/.test(v); }
function validClient(v) { return /^\d+(\.\d+){1,2}$/.test(v); }
function validScreen(v) { return /^\d+\*\d+$/.test(v); }
function validNum(v) { return /^-?\d+(\.\d+)?$/.test(v); }
function validWg(v) { return v.indexOf('jdd01') === 0 && v.length >= 100; }

function normArea(v) {
    const x = String(v).replace(/,/g, '_');
    return /^\d+(_\d+)+$/.test(x) ? x : '';
}

function findBrand(map) {
    const arr = map['d_brand'] || [];
    let fallback = '';
    for (let i = 0; i < arr.length; i++) {
        const v = safeDecode(arr[i]);
        if (v === 'iPhone') return v;
        if (v === 'apple' && !fallback) fallback = v;
    }
    return fallback;
}

function extractDevice(map) {
    const ua = findVal(map, ['user-agent'], validUA);
    let build = findVal(map, ['build'], validBuild);
    let clientVersion = findVal(map, ['clientVersion', 'clientversion'], validClient);
    if (ua) {
        if (!build) {
            const m = ua.match(/appBuild\/(\d{5,8})/);
            if (m) build = m[1];
        }
        if (!clientVersion) {
            const m = ua.match(/jdapp;iPhone;([\d.]+);/);
            if (m) clientVersion = m[1];
        }
    }
    const uuid = findVal(map, ['uuid'], validUuid);
    let openudid = findVal(map, ['openudid'], validUuid);
    if (!openudid) openudid = uuid;

    let d_brand = findBrand(map);
    let osVersion = findVal(map, ['osVersion', 'osversion'], validOS);
    // UA 兜底推导：即使拿不到请求体，也能从 UA 推出品牌与系统版本
    if (!d_brand && ua && ua.indexOf('jdapp;iPhone;') === 0) d_brand = 'iPhone';
    if (!osVersion && ua) {
        const m = ua.match(/CPU iPhone OS (\d+(?:_\d+)+) like Mac OS X/);
        if (m) osVersion = m[1].replace(/_/g, '.');
    }

    return {
        ua: ua,
        uuid: uuid,
        openudid: openudid,
        eid: findVal(map, ['x-api-eid-token'], validEid),
        d_brand: d_brand,
        d_model: findVal(map, ['d_model'], validModel),
        osVersion: osVersion,
        build: build,
        clientVersion: clientVersion,
        screen: findVal(map, ['screen'], validScreen),
        area: normArea(findVal(map, ['area', 'gps_area', 'un_area', 'lbsArea', 'lbsarea', 'lid'], v => !!v)),
        // 只用 lng/lat 或 longitude/latitude；不使用 posLng/gLng 等收货地址字段
        longitude: findVal(map, ['lng', 'longitude', 'lbsLng', 'lbslng'], validNum),
        latitude: findVal(map, ['lat', 'latitude', 'lbsLat', 'lbslat'], validNum),
        // 精确取 unionId，不取 shareUnionId
        unionId: findVal(map, ['unionId', 'unionid'], v => !!v),
        wg: findVal(map, ['wg-sdk-token', 'wgsdktoken', 'wg_token', 'wgtoken'], validWg)
    };
}

function updateAccount(a, map, now) {
    let changed = false;

    const ptKey = findVal(map, ['pt_key'], v => !!v);
    // 账号身份只认 pt_pin；body 里的 pin 可能是助力/加密 pin，不能当账号
    const ptPin = findVal(map, ['pt_pin'], v => !!v);
    const wskey = findVal(map, ['wskey'], v => !!v);

    if (ptKey && ptKey !== a.ptKey) { a.ptKey = ptKey; a.synced = false; changed = true; }
    if (ptPin && safeDecode(ptPin) !== a.ptPin) {
        a.ptPin = safeDecode(ptPin);
        a.ckPin = a.ptPin;
        a.synced = false;
        changed = true;
    }
    if (wskey && wskey !== a.wskey) { a.wskey = wskey; a.wskeyPin = a.ptPin; a.synced = false; changed = true; }

    const dev = extractDevice(map);
    // 用缓存 UA 兜底推导 d_brand/osVersion（本次请求可能没有 jdapp UA，但历史缓存里有）
    const uaForDerive = dev.ua || a.dev.ua;
    if (!dev.d_brand && !a.dev.d_brand && uaForDerive && uaForDerive.indexOf('jdapp;iPhone;') === 0) {
        dev.d_brand = 'iPhone';
    }
    if (!dev.osVersion && !a.dev.osVersion && uaForDerive) {
        const m = uaForDerive.match(/CPU iPhone OS (\d+(?:_\d+)+) like Mac OS X/);
        if (m) dev.osVersion = m[1].replace(/_/g, '.');
    }
    Object.keys(dev).forEach(k => {
        const v = dev[k];
        if (!v) return;
        if (k === 'd_brand' && a.dev.d_brand === 'iPhone' && v === 'apple') return;
        if (a.dev[k] !== v) {
            a.dev[k] = v;
            a.devTs[k] = now;
            if (k === 'eid' || k === 'uuid' || k === 'd_model') a.synced = false;
            changed = true;
        }
    });

    return { changed: changed, ptKey: ptKey, ptPin: ptPin, wskey: wskey };
}

// ======================
// 状态
// ======================
// 从本机 HAR 抓包（2026-12-05）提取的真实设备字段，作为初始值种子。
// 脚本每次运行仍会实时抓取，抓到的新值覆盖种子；若 Surge 拿不到请求体，
// 至少这些真实值能保证同步出完整 Cookie，不再死等。
const DEVICE_SEED = {
    'jd_hGYIktwXCdRW': {
        ua: 'jdapp;iPhone;15.8.30;;;M/5.0;appBuild/170515;jdSupportDarkMode/0;lang/zh_CN;ctype/0;site/CN;ccy/CNY;elder/0;ef/1;ep/%7B%22ciphertype%22%3A5%2C%22cipher%22%3A%7B%22ud%22%3A%22YtDuCQPsYtKyDtHtZtvsYwDtDJVvYtuzDtq2EQG0YJumCNq5C2G3CK%3D%3D%22%2C%22sv%22%3A%22CJYkCK%3D%3D%22%2C%22iad%22%3A%22%22%7D%2C%22ts%22%3A1796434495%2C%22hdid%22%3A%22JM9F1ywUPwflvMIpYPok0tt5k9kW4ArJEU3lfLhxBqw%3D%22%2C%22version%22%3A%221.0.3%22%2C%22appname%22%3A%22com.360buy.jdmobile%22%2C%22ridx%22%3A-1%7D;Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148;supportJDSHWK/1;',
        eid: 'jdd03AMSHTNV4XFC2CCZIEG5E3IRZQP6ZZIEZS2UXBFXMHUNFNP6QMN2PVCXKLV3ZH4FYWWZE3IMQQTAAK5SAFTAXNPEYREAAAANCIPLMB4YAAAAAC4LY7X54YMKSHUX',
        uuid: 'b3d0abb0264cf9bbcc55eb936868d4a900893d70',
        openudid: 'b3d0abb0264cf9bbcc55eb936868d4a900893d70',
        d_brand: 'iPhone',
        d_model: 'iPhone13,2',
        osVersion: '16.0',
        build: '170515',
        clientVersion: '15.8.30',
        screen: '1170*2532',
        area: '19_1607_40152_47424',
        longitude: '114.271533',
        latitude: '22.732315'
    }
};

// 用种子补齐账号缺失的设备字段（只填空，不覆盖实时抓到的值）
function seedDevice(a, pinKey) {
    const seed = DEVICE_SEED[pinKey];
    if (!seed) return false;
    let changed = false;
    Object.keys(seed).forEach(function (k) {
        if (!a.dev[k]) { a.dev[k] = seed[k]; a.devTs[k] = 0; changed = true; }
    });
    return changed;
}

function loadState() {
    try {
        const st = JSON.parse(S.get('JD_STATE')) || null;
        if (!st) return null;
        if (!st.accts || typeof st.accts !== 'object') st.accts = {};
        // 逐个账号做结构迁移，避免旧版状态缺少 dev 字段导致静默崩溃
        Object.keys(st.accts).forEach(function (k) {
            st.accts[k] = normalizeAccount(st.accts[k], k);
        });
        return st;
    } catch { return null; }
}
function saveState(st) { S.set('JD_STATE', JSON.stringify(st)); }

// 兼容旧版脚本（wskey+cookie 简版）留下的 JD_STATE：
// 旧账号结构没有 dev/ptKey/ptPin，直接使用会让新脚本在 a.dev[k]=v 处静默崩溃
function normalizeAccount(a, pinKey) {
    if (!a || typeof a !== 'object') return newAccount();
    if (!a.dev || typeof a.dev !== 'object') a.dev = {};
    if (!a.devTs || typeof a.devTs !== 'object') a.devTs = {};
    if (typeof a.ptKey !== 'string' || !a.ptKey) {
        // 从旧版 ck（pt_key=xxx;pt_pin=xxx;）迁移登录态
        let migrated = '';
        if (typeof a.ck === 'string') {
            const m = a.ck.match(/pt_key=([^;]+)/);
            if (m) migrated = m[1];
        }
        a.ptKey = migrated;
    }
    if (typeof a.ptPin !== 'string' || !a.ptPin) {
        let migrated = pinKey;
        if (typeof a.ck === 'string') {
            const m = a.ck.match(/pt_pin=([^;]+)/);
            if (m) migrated = safeDecode(m[1]);
        }
        a.ptPin = migrated;
    }
    if (typeof a.ckPin !== 'string' || !a.ckPin) a.ckPin = a.ptPin || pinKey;
    if (typeof a.wskey !== 'string') a.wskey = '';
    if (typeof a.wskeyPin !== 'string' || !a.wskeyPin) a.wskeyPin = a.ptPin || pinKey;
    if (typeof a.synced !== 'boolean') a.synced = false;
    if (typeof a.lastTry !== 'number') a.lastTry = 0;
    return a;
}

function newAccount() {
    return {
        wskey: '', wskeyPin: '', ptKey: '', ptPin: '',
        dev: {}, devTs: {},
        synced: false, lastTry: 0
    };
}

const WAIT_THROTTLE_MS = 10 * 60 * 1000;   // 等待类通知：同一账号同一类型 10 分钟最多弹一次

function waitNotify(type, pinKey, title, subtitle, body) {
    // 按时间节流而非按会话，避免反复刷屏
    if (!st.waitTs || typeof st.waitTs !== 'object') st.waitTs = {};
    const nowMs = Date.now();
    if (st.waitTs[type] && nowMs - st.waitTs[type] < WAIT_THROTTLE_MS) {
        log('WAIT skip (throttle):', type);
        return;
    }
    st.waitTs[type] = nowMs;
    saveState(st);
    notify(type + '#' + pinKey, title, subtitle, body, true);
}

function syncNotifyOnce(type, title, subtitle, body) {
    if (!st.syncNotified) st.syncNotified = {};
    if (!st.syncNotified[type]) {
        st.syncNotified[type] = true;
        saveState(st);
        notify(type + '#' + pinKey, title, subtitle, body, true);
    }
}

function missingDevice(a) {
    const out = [];
    Object.keys(REQUIRED_DEVICE_LABELS).forEach(k => {
        if (!a.dev[k]) out.push(REQUIRED_DEVICE_LABELS[k]);
    });
    return out;
}

function cookieFieldNames(a) {
    const d = a.dev;
    const out = ['pt_key', 'pt_pin', 'User-Agent', 'x-api-eid-token', 'uuid',
        'd_brand', 'd_model', 'osVersion', 'build', 'clientVersion'];
    if (d.openudid && d.openudid !== d.uuid) out.push('openudid');
    if (d.screen) out.push('screen');
    if (d.area) out.push('area');
    if (d.longitude) out.push('longitude');
    if (d.latitude) out.push('latitude');
    if (d.wg) out.push('wg-sdk-token');
    if (d.unionId) out.push('unionId');
    return out;
}

function buildCookie(a) {
    const d = a.dev;
    const pairs = [
        ['pt_key', a.ptKey],
        ['pt_pin', a.ptPin],
        ['User-Agent', d.ua],
        ['x-api-eid-token', d.eid],
        ['uuid', d.uuid]
    ];
    if (d.openudid && d.openudid !== d.uuid) pairs.push(['openudid', d.openudid]);
    pairs.push(['d_brand', d.d_brand]);
    pairs.push(['d_model', d.d_model]);
    pairs.push(['osVersion', d.osVersion]);
    pairs.push(['build', d.build]);
    pairs.push(['clientVersion', d.clientVersion]);
    if (d.screen) pairs.push(['screen', d.screen]);
    if (d.area) pairs.push(['area', d.area]);
    if (d.longitude) pairs.push(['longitude', d.longitude]);
    if (d.latitude) pairs.push(['latitude', d.latitude]);
    if (d.wg) pairs.push(['wg-sdk-token', d.wg]);
    if (d.unionId) pairs.push(['unionId', d.unionId]);

    return pairs.filter(p => p[1]).map(p => p[0] + '=' + p[1]).join(';');
}

let st = null;
let pinKey = '';

function main() {
    if (!isJDRequest(url)) {
        log('SKIP non-JD request:', url.substring(0, 80));
        $done({});
        return;
    }

    const map = collectFields();

    const ptPinRaw = findVal(map, ['pt_pin'], v => !!v);
    const wskeyPinRaw = findVal(map, ['pin'], v => !!v);
    const pinRaw = ptPinRaw;
    const ptKeyRaw = findVal(map, ['pt_key'], v => !!v);
    const wskey = findVal(map, ['wskey'], v => !!v);
    const requiredKeys = Object.keys(REQUIRED_DEVICE_LABELS).map(k => k.toLowerCase());
    const hasDeviceData = Object.keys(map).some(k => requiredKeys.indexOf(k) >= 0);

    log('URL:', url.substring(0, 80),
        '| pin:', !!pinRaw, '| wskey:', !!wskey,
        '| pt_key:', !!ptKeyRaw, '| device:', hasDeviceData);

    if (!pinRaw && !wskey && !ptKeyRaw && !hasDeviceData) {
        $done({});
        return;
    }

    const now = Date.now();
    st = loadState();
    if (!st) {
        st = { act: now, waitNotified: {}, syncNotified: {}, orphan: null, accts: {} };
    } else {
        if (!st.waitNotified || typeof st.waitNotified !== 'object') st.waitNotified = {};
        if (!st.syncNotified || typeof st.syncNotified !== 'object') st.syncNotified = {};
        const isNewSession = now - (st.act || 0) > SESSION_GAP_MS;
        if (isNewSession) {
            st.waitNotified = {};
            st.syncNotified = {};
            st.hbNotified = false;
            Object.keys(st.accts || {}).forEach(k => { st.accts[k].synced = false; });
            log('=== NEW SESSION，设备信息缓存保留 ===');
        }
        if (st.orphan && now - (st.orphan.t || 0) > ORPHAN_TTL_MS) st.orphan = null;
    }
    st.act = now;
    if (!st.accts) st.accts = {};
    if (st.hbNotified === undefined) st.hbNotified = false;

    // 心跳：每 10 分钟最多弹一次（仅 DEBUG 模式），用于确认脚本确实在运行
    if (DEBUG) {
        if (!st.hbTs || now - st.hbTs >= WAIT_THROTTLE_MS) {
            st.hbTs = now;
            saveState(st);
            notify('HEARTBEAT#' + (safeDecode(pinRaw) || 'JD'), '📡 JD同步脚本运行中',
                '已捕获京东请求',
                '脚本正常工作中，抓齐字段后自动同步', true);
        }
    }

    if (!pinRaw) {
        if (wskey && (!st.orphan || st.orphan.wskey !== wskey)) {
            st.orphan = { wskey: wskey, pin: safeDecode(wskeyPinRaw), t: now };
            log('NO PT_PIN, wskey stashed silently');
        }
        saveState(st);
        $done({});
        return;
    }

    pinKey = safeDecode(pinRaw);
    let a = st.accts[pinKey];
    if (!a) a = st.accts[pinKey] = newAccount();
    if (!a.ckPin) a.ckPin = pinKey;

    if (!a.wskey && st.orphan && st.orphan.wskey && now - (st.orphan.t || 0) < ORPHAN_TTL_MS) {
        a.wskey = st.orphan.wskey;
        a.wskeyPin = st.orphan.pin || pinKey;
        st.orphan = null;
        log('Adopt orphan wskey for', pinKey);
    }

    const cap = updateAccount(a, map, now);
    // 用 HAR 抓包种子补齐缺失字段（实时抓到的值优先，种子只填空）
    if (seedDevice(a, pinKey)) saveState(st);
    const missing = missingDevice(a);
    saveState(st);

    if (!a.ptKey || !a.ptPin) {
        waitNotify('WAIT_CK', pinKey, '⌛ 仍在等待 Cookie', '账号: ' + pinKey,
            '已抓到设备信息，等 pt_key/pt_pin 后自动同步');
        $done({});
        return;
    }

    if (!a.wskey) {
        waitNotify('WAIT_WSKEY', pinKey, '⌛ 仍在等待 WSKEY', '账号: ' + pinKey,
            '已获取 Cookie，拿到 WSKEY 后自动同步');
        $done({});
        return;
    }

    // 必须全部字段齐全才同步完整 Cookie（种子已保证齐全，除非是从未抓过的其他账号）
    const isFull = missing.length === 0;

    if (!isFull && a.everFull) {
        // 曾经写入过完整版，本次仍缺字段 → 不用残缺数据覆盖青龙
        log('Keep full cookie in QL, skip partial sync for', pinKey);
        $done({});
        return;
    }

    if (a.ckPin !== pinKey) {
        log('Cookie belongs to another pin, skip');
        $done({});
        return;
    }

    if (now - (a.lastTry || 0) < RETRY_GAP_MS) {
        log('Retry throttle for', pinKey);
        $done({});
        return;
    }

    a.lastTry = now;
    saveState(st);

    const tasks = [
        { name: 'JD_WSCK', value: 'pin=' + (a.wskeyPin || pinKey) + ';wskey=' + a.wskey + ';' },
        { name: 'JD_COOKIE', value: buildCookie(a) }
    ];

    const syncStart = Date.now();
    const fields = cookieFieldNames(a);
    const fieldCount = fields.length;
    log('Syncing full cookie (' + fieldCount + ' fields):', tasks.map(t => t.name).join(' + '), 'for', pinKey);
    syncNotifyOnce('SYNC_GO', '⏳ 开始同步到青龙', '账号: ' + pinKey,
        '已抓取 WSKEY + 完整 Cookie（' + fieldCount + ' 个字段），正在写入青龙…');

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

    function getToken(cb, retries) {
        const n = typeof retries === 'number' ? retries : 0;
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
            if (n < MAX_RETRIES) {
                log('Token failed:', reason, '| retry ' + (n + 1));
                setTimeout(() => getToken(cb, n + 1), RETRY_DELAY);
            } else {
                finish(false, '无法连接青龙：' + reason);
            }
        });
    }

    function findEnv(token, name, cb) {
        const pins = [pinKey, a.ptPin].filter(p => p);
        const searchUrl = QL_URL + '/open/envs?searchValue=' + encodeURIComponent(name) + '&t=' + Date.now();
        $httpClient.get({ url: searchUrl, headers: { Authorization: 'Bearer ' + token } }, function (err, res, respBody) {
            if (err || !respBody) { cb(null); return; }
            try {
                const list = JSON.parse(respBody).data || [];
                const env = list.find(x =>
                    x.name === name && x.value &&
                    (pins.some(p => x.value.indexOf(p) >= 0) || String(x.remarks || '').indexOf(pinKey) >= 0)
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

    function finish(success, detail) {
        const elapsed = Math.max(1, Math.round((Date.now() - syncStart) / 1000));
        const cur = loadState() || st;
        const acc = cur.accts[pinKey];
        if (success && acc) {
            acc.synced = true;
        }
        cur.act = Date.now();
        saveState(cur);

        if (success) {
            const cur2 = loadState() || st;
            const acc2 = cur2.accts[pinKey];
            if (acc2) { acc2.everFull = true; saveState(cur2); }
            syncNotifyOnce('SYNC_OK', '✅ 同步完成',
                '耗时 ' + elapsed + ' 秒 · 账号: ' + pinKey,
                detail + '\n字段：' + cookieFieldNames(a).join('、'));
        } else {
            syncNotifyOnce('SYNC_FAIL', '⚠️ 同步未完成',
                '耗时 ' + elapsed + ' 秒 · 账号: ' + pinKey,
                detail + '\n稍后重新打开京东 App 会再试一次。');
        }
        $done({});
    }
}

// 只要可能是京东相关请求就交给 main 判断（部分请求设备字段只出现在 URL 查询参数里）
if (!cookie && !body && !isJDRequest(url)) {
    log('NO COOKIE / NO BODY');
    $done({});
} else {
    // 任何未捕获错误都会弹窗提示（Surge 默认静默吞掉脚本异常，这是之前"没反应"的元凶之一）
    try {
        main();
    } catch (e) {
        const msg = (e && e.message) ? e.message : String(e);
        log('FATAL:', msg);
        try {
            $notification.post('⚠️ JD同步脚本出错', '请截图反馈', msg);
        } catch {}
        $done({});
    }
}
