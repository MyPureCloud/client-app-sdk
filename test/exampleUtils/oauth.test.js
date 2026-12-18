// Behavioral tests for examples/utils/oauth.js with a stubbed browser + platform-client.
// Run with: npm run test:examples
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');
const crypto = require('crypto');
const path = require('path');

const SRC = fs.readFileSync(path.join(__dirname, '../../examples/utils/oauth.js'), 'utf8');

function makeStorage(initial = {}, { blocked = false } = {}) {
    const data = Object.assign({}, initial);
    const guard = () => { if (blocked) { const e = new Error('SecurityError: storage blocked'); e.name = 'SecurityError'; throw e; } };
    return {
        data,
        api: {
            getItem: k => { guard(); return k in data ? data[k] : null; },
            setItem: (k, v) => { guard(); data[k] = String(v); },
            removeItem: k => { guard(); delete data[k]; },
            key: i => { guard(); return Object.keys(data)[i] === undefined ? null : Object.keys(data)[i]; },
            get length() { guard(); return Object.keys(data).length; }
        }
    };
}

function makeEnv({ hash = '', search = '?gcHostOrigin=https%3A%2F%2Fapps.inindca.com&gcTargetEnv=prod', framed = true, opener = null, store = {}, storage, blockStorage = false, tokensMe, popupBlocked = false, noPopupField = false } = {}) {
    const listeners = {};
    const calls = { postMessage: [], close: 0, stop: 0, replaceState: [], setAccessToken: [], login: [] };
    const st = storage || makeStorage(store, { blocked: blockStorage });
    const win = {
        location: { hash, search, origin: 'https://demo.example.com', protocol: 'https:', host: 'demo.example.com', pathname: '/demo-client-apps/development/interactionsDemo.html' },
        history: { replaceState: (a, b, url) => calls.replaceState.push(url) },
        opener,
        close: () => { calls.close++; },
        stop: () => { calls.stop++; },
        // Delivers to this window's 'message' listeners, like a real postMessage from the popup
        postMessage: (msg, origin) => {
            calls.postMessage.push([msg, origin]);
            (listeners.message || []).slice().forEach(fn => fn({ data: msg, origin: 'https://demo.example.com' }));
        },
        addEventListener: (t, fn) => { (listeners[t] = listeners[t] || []).push(fn); },
        removeEventListener: (t, fn) => { listeners[t] = (listeners[t] || []).filter(f => f !== fn); },
        crypto: { getRandomValues: a => crypto.randomFillSync(a) }
    };
    win.self = win;
    win.top = framed ? {} : win;
    const client = {
        setEnvironment() {}, setPersistSettings() {},
        // Like platform-client-v2 with persisted settings: saves only accessToken, keeps the rest
        setAccessToken: t => {
            calls.setAccessToken.push(t);
            try {
                const d = JSON.parse(st.api.getItem('purecloud_auth_data') || '{}');
                d.accessToken = t;
                st.api.setItem('purecloud_auth_data', JSON.stringify(d));
            } catch (e) { /* storage blocked */ }
        },
        callApi: (path, method) => { calls.callApi = [path, method]; return (tokensMe || (() => Promise.resolve()))(); },
        // Popup mode mimics platform-client-v2 259: a 'message' listener that accepts any
        // gc_auth_popup message whose origin matches the redirect URI (no state check), sets the
        // token and resolves; removed when settled
        loginImplicitGrant: (id, uri, opts) => new Promise((resolve, reject) => {
            let onMessage = null;
            const done = fn => v => { if (onMessage) { win.removeEventListener('message', onMessage); onMessage = null; } fn(v); };
            // Popup mode only opens straight from the click when no token is saved; otherwise the SDK
            // checks it over the network first
            const savedToken = (() => { try { return JSON.parse(st.api.getItem('purecloud_auth_data') || '{}').accessToken; } catch (e) { return undefined; } })();
            const entry = { id, uri, opts, savedToken, resolve: done(resolve), reject: done(reject) };
            if (opts.authPopupConfiguration && opts.authPopupConfiguration.usePopup) {
                onMessage = event => {
                    if (!event.data || event.data.name !== 'gc_auth_popup' || !uri.startsWith(event.origin)) { return; }
                    const m = /access_token=([^&]+)/.exec(event.data.hash);
                    if (m) { client.setAccessToken(m[1]); entry.resolve({ accessToken: m[1] }); }
                    else { entry.reject(new Error('[Error] Auth Error: [access_denied]')); }
                };
                win.addEventListener('message', onMessage);
                // Like the SDK's window.open result: null when blocked
                if (!noPopupField) {
                    client._authPopupWindow = popupBlocked ? null : { closed: false };
                }
            }
            calls.login.push(entry);
        })
    };
    if (!noPopupField) {
        client._authPopupWindow = null;
    }
    const doc = { title: '', documentElement: { innerHTML: '<head></head><body></body>' } };
    const platformClient = undefined; // not a global in real pages
    const ctx = { window: win, document: doc, localStorage: st.api, platformClient, console, unescape, Promise, setTimeout, clearTimeout, Uint8Array, JSON, Date, Object, Array, String, parseInt, Error };
    vm.createContext(ctx);
    vm.runInContext(SRC + '\n;this.__api = { authenticate, watchForSignIn, isSignInRequired, getAuthFailureMessage, IS_AUTH_POPUP_LANDING };', ctx);
    const fireStorage = (key, newValue) => (listeners.storage || []).slice().forEach(fn => fn({ key, newValue }));
    return { api: ctx.__api, win, doc, storage: st.data, sharedStorage: st, calls, client, fireStorage, listeners };
}

// Opens a popup in `env` and returns the nonce and SDK call
function openPopup(env) {
    const p = env.api.authenticate(env.client, 'mypurecloud.com', 's', { interactive: true });
    const call = env.calls.login[env.calls.login.length - 1];
    const nonce = call.opts.state.match(/^gcAuthPopup=([0-9a-f]{32})$/)[1];
    return { p, call, nonce };
}

// Loads the landing page as a popup of `openerEnv`. It gets its own storage, like a top-level popup
// of an iframe framed cross-site
function land(openerEnv, nonce, fragment, extra = {}) {
    return makeEnv(Object.assign({
        hash: `#${fragment}&state=gcAuthPopup%3D${nonce}`,
        opener: openerEnv ? openerEnv.win : null,
        framed: false
    }, extra));
}

const tick = () => new Promise(r => setImmediate(r));
const wait = ms => new Promise(r => setTimeout(r, ms));
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// The popup isn't closed and shows what to do, so the user isn't left waiting on nothing
function assertOrphaned(popup) {
    assert.strictEqual(popup.api.IS_AUTH_POPUP_LANDING, true);
    assert.strictEqual(popup.calls.close, 0);
    assert.strictEqual(popup.calls.stop, 1);
    assert.match(popup.doc.documentElement.innerHTML, /Sign in couldn't be completed\. Close this window and reload the app\./);
    assert.ok(!popup.calls.replaceState[0].includes('access_token'));
    assert.ok(!JSON.parse(popup.storage.purecloud_auth_data || '{}').accessToken, 'the popup never saves the token');
}

test('landing: opener out of reach (e.g. partitioned or cut off) shows a message instead of closing', () => {
    const hash = '#access_token=tok123&expires_in=3600&token_type=bearer&state=gcAuthPopup%3D' + 'a'.repeat(32);
    const env = makeEnv({ framed: false, hash });
    assertOrphaned(env);
    assert.deepStrictEqual(Object.keys(env.storage), [], 'nothing handed over through storage');
});

test('landing: ignores inline redirect state', () => {
    const env = makeEnv({ hash: '#access_token=t&state=gcHostOrigin%3Dx%26gcTargetEnv%3Dprod', framed: false });
    assert.strictEqual(env.api.IS_AUTH_POPUP_LANDING, false);
    assert.strictEqual(env.calls.stop, 0);
});

test('landing: a nonce the opener isn\'t waiting for is not handed over', async () => {
    const env = makeEnv();
    const { p } = openPopup(env);
    let settled = false;
    p.then(() => { settled = true; }, () => { settled = true; });
    const popup = land(env, 'f'.repeat(32), 'access_token=t');
    assertOrphaned(popup);
    await tick();
    assert.strictEqual(settled, false);
    assert.deepStrictEqual(env.calls.setAccessToken, [null]);
});

test('landing: a framed page is never the login popup', () => {
    const env = makeEnv({ hash: '#access_token=t&state=gcAuthPopup%3Dabc' });
    assert.strictEqual(env.api.IS_AUTH_POPUP_LANDING, false);
    assert.strictEqual(env.calls.stop, 0);
});

test('landing window: authenticate never settles', async () => {
    const env = makeEnv({ framed: false, hash: '#access_token=t&state=gcAuthPopup%3Dabc' });
    let settled = false;
    env.api.authenticate(env.client, 'inindca.com', 's').then(() => { settled = true; }, () => { settled = true; });
    await tick();
    assert.strictEqual(settled, false);
    assert.strictEqual(env.calls.login.length, 0);
});

test('framed, no stored token: sign in required, no popup', async () => {
    const env = makeEnv();
    const err = await env.api.authenticate(env.client, 'mypurecloud.com', 's').catch(e => e);
    assert.ok(env.api.isSignInRequired(err));
    assert.strictEqual(env.calls.login.length, 0);
    assert.match(env.api.getAuthFailureMessage(err), /Sign in to continue/);
});

test('framed, expired stored token: sign in required', async () => {
    const env = makeEnv({ store: { purecloud_auth_data: JSON.stringify({ accessToken: 'old', tokenExpiryTime: Date.now() - 1 }) } });
    const err = await env.api.authenticate(env.client, 'mypurecloud.com', 's').catch(e => e);
    assert.ok(env.api.isSignInRequired(err));
});

test('framed, valid stored token: resolves without popup', async () => {
    const env = makeEnv({ store: { purecloud_auth_data: JSON.stringify({ accessToken: 'good' }) } });
    await env.api.authenticate(env.client, 'mypurecloud.com', 's');
    assert.deepStrictEqual(env.calls.setAccessToken, ['good']);
    assert.deepStrictEqual(env.calls.callApi, ['/api/v2/tokens/me', 'GET']);
    assert.strictEqual(env.calls.login.length, 0);
});

test('framed, stored token 401: clears it, sign in required', async () => {
    const env = makeEnv({ store: { purecloud_auth_data: JSON.stringify({ accessToken: 'bad' }) }, tokensMe: () => Promise.reject({ status: 401 }) });
    const err = await env.api.authenticate(env.client, 'mypurecloud.com', 's').catch(e => e);
    assert.ok(env.api.isSignInRequired(err));
    assert.deepStrictEqual(env.calls.setAccessToken, ['bad', null]);
});

test('stored token 503 keeps it and stays retryable', async () => {
    const env = makeEnv({ store: { purecloud_auth_data: JSON.stringify({ accessToken: 'ok' }) }, tokensMe: () => Promise.reject({ status: 503, message: 'down' }) });
    const err = await env.api.authenticate(env.client, 'mypurecloud.com', 's').catch(e => e);
    assert.ok(env.api.isSignInRequired(err), 'Sign in stays available');
    assert.match(env.api.getAuthFailureMessage(err), /down/);
    assert.deepStrictEqual(env.calls.setAccessToken, ['ok']);
    assert.strictEqual(JSON.parse(env.storage.purecloud_auth_data).accessToken, 'ok');
});

test('interactive: opens popup to this page with nonce state, cleans up on success', async () => {
    const env = makeEnv();
    const { p, call, nonce } = openPopup(env);
    assert.strictEqual(call.uri, 'https://demo.example.com/demo-client-apps/development/interactionsDemo.html');
    assert.strictEqual(call.opts.authPopupConfiguration.usePopup, true);
    assert.strictEqual(call.opts.authPopupConfiguration.popupTimeout, 120000);
    assert.strictEqual(call.opts.authPopupConfiguration.autoClosePopup, false);
    assert.ok(nonce);
    assert.deepStrictEqual(Object.keys(env.storage), ['purecloud_auth_data'], 'no popup keys in storage');
    call.resolve({ accessToken: 'x' });
    await p;
    assert.strictEqual((env.listeners.storage || []).length, 0);
});

test('blocked popup fails fast with what to do, Sign in stays available', async () => {
    const env = makeEnv({ popupBlocked: true });
    const { p } = openPopup(env);
    const err = await p.catch(e => e);
    assert.ok(env.api.isSignInRequired(err));
    const msg = env.api.getAuthFailureMessage(err);
    assert.match(msg, /login window was blocked/);
    assert.match(msg, /sandbox needs allow-popups/);
});

test('popup closed before signing in fails without waiting for the timeout', async () => {
    const env = makeEnv();
    const { p } = openPopup(env);
    env.client._authPopupWindow.closed = true;
    const err = await p.catch(e => e);
    assert.ok(env.api.isSignInRequired(err));
    assert.match(env.api.getAuthFailureMessage(err), /login window was closed/);
});

test('popup still open keeps waiting', async () => {
    const env = makeEnv();
    const { p } = openPopup(env);
    let settled = false;
    p.then(() => { settled = true; }, () => { settled = true; });
    await wait(5);
    assert.strictEqual(settled, false);
});

test('an SDK without _authPopupWindow just waits for its timeout', async () => {
    const env = makeEnv({ noPopupField: true });
    const { p, call } = openPopup(env);
    let settled = false;
    p.then(() => { settled = true; }, () => { settled = true; });
    await wait(5);
    assert.strictEqual(settled, false);
    call.reject(new Error('[Error] Authentication Popup Timeout'));
    const err = await p.catch(e => e);
    assert.match(env.api.getAuthFailureMessage(err), /timed out/);
});

test('a popup closed after the timeout does not report again', async () => {
    const env = makeEnv();
    const { p, call } = openPopup(env);
    call.reject(new Error('[Error] Authentication Popup Timeout'));
    const err = await p.catch(e => e);
    env.client._authPopupWindow.closed = true;
    await wait(5);
    assert.match(env.api.getAuthFailureMessage(err), /timed out/);
});

test('interactive: landing delivers to opener directly before SDK message', async () => {
    const env = makeEnv();
    const { p, call, nonce } = openPopup(env);
    const popup = land(env, nonce, 'access_token=direct&expires_in=3600');
    assert.strictEqual(popup.api.IS_AUTH_POPUP_LANDING, true);
    await p;
    assert.deepStrictEqual(env.calls.setAccessToken, [null, 'direct']);
    assert.strictEqual(popup.calls.close, 1);
    call.reject(new Error('[Error] Authentication Popup Timeout')); // late SDK result is ignored
    await tick();
});

test('interactive: popup with no opener (cross-site partitioned storage) shows a message, iframe not signed in', async () => {
    const env = makeEnv();
    const { p, nonce } = openPopup(env);
    let settled = false;
    p.then(() => { settled = true; }, () => { settled = true; });
    const popup = land(null, nonce, 'access_token=orphan');
    assertOrphaned(popup);
    await tick();
    assert.strictEqual(settled, false, 'the iframe is still waiting, not wrongly signed in');
    assert.deepStrictEqual(env.calls.setAccessToken, [null]);
});

test('sign in finished after the timeout still signs the iframe in (opener present)', async () => {
    const env = makeEnv();
    const { p, call, nonce } = openPopup(env);
    call.reject(new Error('[Error] Authentication Popup Timeout'));
    const err = await p.catch(e => e);
    assert.ok(env.api.isSignInRequired(err));
    let fired = 0;
    env.api.watchForSignIn(() => { fired++; });

    const popup = land(env, nonce, 'access_token=late&expires_in=3600');
    assert.strictEqual(popup.api.IS_AUTH_POPUP_LANDING, true, 'landing still recognizes the popup after timeout');
    assert.strictEqual(popup.calls.close, 1);
    assert.strictEqual(fired, 1);
    assert.deepStrictEqual(env.calls.setAccessToken, [null, 'late']);
    // The demo's watcher callback runs authenticate(false); it must use the late token
    await env.api.authenticate(env.client, 'mypurecloud.com', 's');
    assert.deepStrictEqual(env.calls.setAccessToken, [null, 'late', 'late']);
});

test('unrelated token writes do not satisfy an in-flight attempt or the watcher', async () => {
    const env = makeEnv();
    const { p, call } = openPopup(env);
    let settled = false;
    p.then(() => { settled = true; }, () => { settled = true; });
    env.fireStorage('purecloud_auth_data', JSON.stringify({ accessToken: 'otherTab' }));
    await tick();
    assert.strictEqual(settled, false);
    assert.deepStrictEqual(env.calls.setAccessToken, [null]);

    call.reject(new Error('[Error] Authentication Popup Timeout'));
    await p.catch(() => {});
    let fired = 0;
    env.api.watchForSignIn(() => { fired++; });
    env.fireStorage('purecloud_auth_data', JSON.stringify({ accessToken: 'otherTab2' }));
    assert.strictEqual(fired, 0);
});

test('blocked storage still opens the popup and signs in via the opener', async () => {
    const env = makeEnv({ blockStorage: true });
    const { p, call, nonce } = openPopup(env);
    assert.strictEqual(env.calls.login.length, 1);
    const popup = land(env, nonce, 'access_token=noStorage');
    assert.strictEqual(popup.api.IS_AUTH_POPUP_LANDING, true, 'recognized through the opener');
    assert.strictEqual(env.calls.postMessage.length, 0, 'handed over directly, no SDK message');
    await p;
    assert.deepStrictEqual(env.calls.setAccessToken, [null, 'noStorage']);
    assert.ok(call);
});

test('blocked storage on the opener with SDK success resolves', async () => {
    const env = makeEnv({ blockStorage: true });
    const { p, call } = openPopup(env);
    call.resolve({ accessToken: 'sdk' });
    await p;
});

test('cancel/deny keeps Sign in available and shows the OAuth error', async () => {
    const env = makeEnv();
    const { p, call } = openPopup(env);
    call.reject(new Error('[Error] Auth Error: [access_denied] The user denied access'));
    const err = await p.catch(e => e);
    assert.ok(env.api.isSignInRequired(err), 'retryable');
    assert.match(env.api.getAuthFailureMessage(err), /access_denied/);
    assert.doesNotMatch(env.api.getAuthFailureMessage(err), /timed out/);
});

test('non-Error rejection from the popup is still retryable', async () => {
    const env = makeEnv();
    const { p, call } = openPopup(env);
    call.reject('[Error] Popup closed');
    const err = await p.catch(e => e);
    assert.ok(env.api.isSignInRequired(err));
    assert.match(env.api.getAuthFailureMessage(err), /Popup closed/);
});

test('interactive: landing error delivered directly rejects as retryable', async () => {
    const env = makeEnv();
    const { p, nonce } = openPopup(env);
    land(env, nonce, 'error=access_denied&error_description=denied');
    const err = await p.catch(e => e);
    assert.ok(env.api.isSignInRequired(err));
    assert.match(env.api.getAuthFailureMessage(err), /access_denied/);
});

test('a late result from an older popup does not touch a newer attempt', async () => {
    const env = makeEnv();
    const a = openPopup(env);
    a.call.reject(new Error('[Error] Authentication Popup Timeout'));
    await a.p.catch(() => {});
    const b = openPopup(env);
    let bSettled = false;
    b.p.then(() => { bSettled = true; }, () => { bSettled = true; });

    const popupA = land(env, a.nonce, 'access_token=fromA');
    assert.strictEqual(popupA.api.IS_AUTH_POPUP_LANDING, true, 'A still closes');
    assert.strictEqual(popupA.calls.close, 1);
    await tick();
    assert.strictEqual(bSettled, false, 'B is not settled by A');
    assert.notStrictEqual(JSON.parse(env.storage.purecloud_auth_data).accessToken, 'fromA', "A's token is not saved for a reload");
    assert.deepStrictEqual(env.calls.setAccessToken, [null, null], "A's token is not applied");

    const popupB = land(env, b.nonce, 'access_token=fromB');
    assert.strictEqual(popupB.api.IS_AUTH_POPUP_LANDING, true);
    await b.p;
    assert.deepStrictEqual(env.calls.setAccessToken, [null, null, 'fromB']);
});

test('malformed escapes in the fragment still hand off and close', async () => {
    const env = makeEnv();
    const { p, nonce } = openPopup(env);
    const popup = land(env, nonce, 'error=access_denied&error_description=%E0%A4%A');
    assert.strictEqual(popup.api.IS_AUTH_POPUP_LANDING, true);
    assert.strictEqual(popup.calls.close, 1);
    assert.strictEqual(popup.calls.stop, 1);
    const err = await p.catch(e => e);
    assert.match(env.api.getAuthFailureMessage(err), /access_denied/);
});

test('malformed query string does not break the page', () => {
    const env = makeEnv({ search: '?gcHostOrigin=%E0%A4%A&gcTargetEnv=prod' });
    assert.strictEqual(env.api.IS_AUTH_POPUP_LANDING, false);
});

test('accepted popup token is saved with its own expiry, not the old one', async () => {
    const env = makeEnv({ store: { purecloud_auth_data: JSON.stringify({ accessToken: 'old', tokenExpiryTime: Date.now() - 1000, tokenExpiryTimeString: 'past' }) } });
    const { p, call, nonce } = openPopup(env);
    call.reject(new Error('[Error] Authentication Popup Timeout'));
    await p.catch(() => {});
    land(env, nonce, 'access_token=fresh&expires_in=3600');
    const saved = JSON.parse(env.storage.purecloud_auth_data);
    assert.strictEqual(saved.accessToken, 'fresh');
    assert.ok(saved.tokenExpiryTime > Date.now(), 'expiry is the new token\'s');
    // A reload (new window, same storage) reuses it
    const reloaded = makeEnv({ storage: env.sharedStorage });
    await reloaded.api.authenticate(reloaded.client, 'mypurecloud.com', 's');
});

test('superseded popup cannot settle the newer attempt through the SDK message listener', async () => {
    const env = makeEnv();
    const a = openPopup(env);
    a.call.reject(new Error('[Error] Authentication Popup Timeout'));
    await a.p.catch(() => {});
    const b = openPopup(env);
    let bSettled = false;
    b.p.then(() => { bSettled = true; }, () => { bSettled = true; });
    land(env, a.nonce, 'access_token=TOKEN_FROM_OLD_POPUP');
    await tick();
    assert.strictEqual(bSettled, false, 'B not settled by A');
    assert.deepStrictEqual(env.calls.setAccessToken, [null, null], "A's token never reaches the client");
    land(env, b.nonce, 'access_token=fromB');
    await b.p;
    assert.strictEqual(env.calls.setAccessToken[env.calls.setAccessToken.length - 1], 'fromB');
});

test('duplicate state in the fragment does not throw', () => {
    const env = makeEnv({ framed: false, hash: '#access_token=t&state=gcAuthPopup%3Dabc&state=other' });
    assert.strictEqual(env.api.IS_AUTH_POPUP_LANDING, false);
    assert.strictEqual(env.calls.stop, 0);
});

test('duplicate access_token in the fragment does not throw', () => {
    const env = makeEnv({ framed: false, hash: '#access_token=t&access_token=u&state=gcAuthPopup%3Dabc' });
    assert.strictEqual(env.api.IS_AUTH_POPUP_LANDING, false);
});

test('a fragment key named hasOwnProperty does not break the page', async () => {
    const env = makeEnv();
    const { p, nonce } = openPopup(env);
    const popup = land(env, nonce, 'hasOwnProperty=x&access_token=t');
    assert.strictEqual(popup.api.IS_AUTH_POPUP_LANDING, true);
    assert.strictEqual(popup.calls.close, 1);
    await p;
});

test('a query key named hasOwnProperty does not break popup mode', async () => {
    const env = makeEnv({ framed: false, search: '?hasOwnProperty=x&gcUsePopupAuth=true' });
    const err = await env.api.authenticate(env.client, 'mypurecloud.com', 's').catch(e => e);
    assert.ok(env.api.isSignInRequired(err));
});

test('a timeout checking the kept token is not reported as a popup timeout', async () => {
    const env = makeEnv({ store: { purecloud_auth_data: JSON.stringify({ accessToken: 'ok' }) }, tokensMe: () => { const e = new Error('Request timed out'); e.name = 'TimeoutError'; return Promise.reject(e); } });
    const err = await env.api.authenticate(env.client, 'mypurecloud.com', 's').catch(e => e);
    assert.ok(env.api.isSignInRequired(err));
    const msg = env.api.getAuthFailureMessage(err);
    assert.match(msg, /Couldn't check your sign in/);
    assert.match(msg, /Request timed out/);
    assert.doesNotMatch(msg, /allow popups/);
});

test('watchForSignIn: authenticate stops it', async () => {
    const env = makeEnv();
    const { p, call, nonce } = openPopup(env);
    call.reject(new Error('[Error] Authentication Popup Timeout'));
    await p.catch(() => {});
    let fired = 0;
    env.api.watchForSignIn(() => { fired++; });
    env.api.authenticate(env.client, 'mypurecloud.com', 's').catch(() => {});
    land(env, nonce, 'access_token=late3');
    assert.strictEqual(fired, 0);
});

test('landing: state encoded twice by the login page is still recognized', async () => {
    const env = makeEnv();
    const { p, nonce } = openPopup(env);
    const popup = makeEnv({ hash: `#access_token=twice&state=gcAuthPopup%253D${nonce}`, opener: env.win, framed: false });
    assert.strictEqual(popup.api.IS_AUTH_POPUP_LANDING, true);
    await p;
    assert.deepStrictEqual(env.calls.setAccessToken, [null, 'twice']);
});

test('landing: a popup whose app was reloaded shows the message instead of running the demo', async () => {
    const env = makeEnv();
    const { nonce } = openPopup(env);
    const reloaded = makeEnv({ storage: env.sharedStorage });
    assertOrphaned(land(reloaded, nonce, 'access_token=t'));
});

test('Sign in after an expired saved token opens the popup without a token check first', async () => {
    const env = makeEnv({ store: { purecloud_auth_data: JSON.stringify({ accessToken: 'old', tokenExpiryTime: Date.now() - 1 }) } });
    await env.api.authenticate(env.client, 'mypurecloud.com', 's').catch(() => {});
    const { call } = openPopup(env);
    assert.ok(!call.savedToken, 'no saved token for the SDK to check');
});

test('Sign in after a failed token check opens the popup without a token check first', async () => {
    const env = makeEnv({ store: { purecloud_auth_data: JSON.stringify({ accessToken: 'ok' }) }, tokensMe: () => Promise.reject({ status: 503, message: 'down' }) });
    await env.api.authenticate(env.client, 'mypurecloud.com', 's').catch(() => {});
    const { call } = openPopup(env);
    assert.ok(!call.savedToken, 'no saved token for the SDK to check');
});

test('popup timeout message tells the user to finish in the open login window', async () => {
    const env = makeEnv();
    const { p, call } = openPopup(env);
    call.reject(new Error('[Error] Authentication Popup Timeout'));
    const err = await p.catch(e => e);
    assert.match(env.api.getAuthFailureMessage(err), /still open, finish signing in there/);
});

test('standalone without flag: inline redirect, restores state', async () => {
    const env = makeEnv({ framed: false });
    const p = env.api.authenticate(env.client, 'mypurecloud.com', 'gcHostOrigin=a&gcTargetEnv=b');
    const call = env.calls.login[0];
    assert.strictEqual(call.opts.authPopupConfiguration, undefined);
    assert.strictEqual(call.opts.state, 'gcHostOrigin=a&gcTargetEnv=b');
    call.resolve({ state: 'gcHostOrigin=a&gcTargetEnv=b' });
    await p;
    assert.ok(env.calls.replaceState[0].endsWith('?gcHostOrigin=a&gcTargetEnv=b'));
});

test('standalone with gcUsePopupAuth=true: popup mode', async () => {
    const env = makeEnv({ framed: false, search: '?gcUsePopupAuth=true' });
    const err = await env.api.authenticate(env.client, 'mypurecloud.com', 's').catch(e => e);
    assert.ok(env.api.isSignInRequired(err));
});

(async () => {
    let failed = 0;
    for (const [name, fn] of tests) {
        try { await Promise.race([fn(), new Promise((_, rej) => setTimeout(() => rej(new Error('timed out (promise never settled)')), 500))]); console.log('PASS', name); } catch (e) { failed++; console.log('FAIL', name, '\n  ', e.message); }
    }
    console.log(`\n${tests.length - failed}/${tests.length} passed`);
    process.exit(failed ? 1 : 0);
})();
