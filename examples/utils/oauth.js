// Authenticate with Genesys Cloud
//
// The login page can't load in an iframe, so when framed (or with usePopupAuth, pcUsePopupAuth or
// gcUsePopupAuth) it opens in a popup instead. authenticate() on page load only reuses a saved token;
// when isSignInRequired(err), show a Sign in button that calls authenticate(..., { interactive: true }),
// since browsers block popups not opened from a click. The popup redirects back to this page, so load
// this script first in <head>. The embedding iframe needs allow-popups in its sandbox.

const AUTH_POPUP_TIMEOUT_MS = 30000;
// How long a timed-out popup can still finish and sign the user in
const LATE_SIGN_IN_WINDOW_MS = 10 * 60 * 1000;
// Where platform-client-v2 saves the token with setPersistSettings(true)
const SDK_AUTH_STORAGE_KEY = 'purecloud_auth_data';
// Marks the OAuth state of popups we open
const POPUP_STATE_PARAM = 'gcAuthPopup';
const POPUP_PENDING_KEY_PREFIX = 'gc_auth_popup_pending:';
const POPUP_RESULT_KEY_PREFIX = 'gc_auth_popup_result:';
const POPUP_OPENER_API = '__gcAuthPopup';

// Popup sign ins that can still finish, by nonce
const popupAttempts = {};
let receivedAuthData = null;
let lateSignInCallback = null;
let lateSignInUnclaimed = false;

window[POPUP_OPENER_API] = {
    isPending: nonce => Object.prototype.hasOwnProperty.call(popupAttempts, nonce),
    deliver: (nonce, result) => receivePopupResult(nonce, result)
};

const IS_AUTH_POPUP_LANDING = handleAuthPopupLanding();

function authenticate(client, pcEnvironment, state, options) {
    if (IS_AUTH_POPUP_LANDING) {
        // This page is the login popup and is closing
        return new Promise(() => {});
    }
    const interactive = !!(options && options.interactive);

    // Allow targeting a different environment when host app is running locally
    const platformEnvironment = pcEnvironment === 'localhost' ? 'mypurecloud.com' : pcEnvironment;
    /*
    * Note: To use this app in your own org, you will need to create your own OAuth2 Client(s)
    * in your Genesys Cloud org.  After creating the Implicit grant client, map the client id(s) to
    * the specified region key(s) in the object below, deploy the page, and configure an app to point to that URL.
    */
    const pcOAuthClientIds = {'mypurecloud.com': 'implicit-oauth-client-id-here'};
    const clientId = pcOAuthClientIds[platformEnvironment];
    if (!clientId) {
        const defaultErr = platformEnvironment + ': Unknown/Unsupported Genesys Cloud Environment';
        const localErr = `
            The host app is running locally and the target platform client environment was mapped to '${platformEnvironment}'.
            Ensure that you have an oauth client specified for this environment.
        `;
        return Promise.reject(new Error(pcEnvironment === 'localhost' ? localErr : defaultErr));
    }

    client.setEnvironment(platformEnvironment);
    client.setPersistSettings(true);

    const { origin, protocol, host, pathname } = window.location;
    const redirectUrl = (origin || `${protocol}//${host}`) + pathname;

    if (!usePopupAuth()) {
        return client.loginImplicitGrant(clientId, redirectUrl, { state })
            .then(data => {
                window.history.replaceState(null, '', `${pathname}?${data.state}`);
            });
    }

    stopWatching();
    if (!interactive) {
        return loginWithStoredToken(client);
    }
    return loginWithPopup(client, clientId, redirectUrl);
}

// Calls back once if a popup finishes after its timeout
function watchForSignIn(callback) {
    stopWatching();
    if (lateSignInUnclaimed) {
        lateSignInUnclaimed = false;
        setTimeout(callback, 0);
        return;
    }
    lateSignInCallback = callback;
}

function isSignInRequired(error) {
    return !!error && (error.name === 'SignInRequiredError' || error.authPopupFailed === true ||
        error.authCheckFailed === true || isAuthPopupTimeout(error));
}

function isAuthPopupTimeout(error) {
    if (!error) {
        return false;
    }
    // platform-client-v2 rejects with '[Error] Authentication Popup Timeout'
    const message = (error.message || String(error)).toLowerCase();
    return error.name === 'TimeoutError' || message.indexOf('popup timeout') !== -1;
}

function getAuthFailureMessage(error) {
    // Checked first, since the token check can also time out
    if (error && error.authCheckFailed === true) {
        return 'Couldn\'t check your sign in with Genesys Cloud - ' + errorText(error) + '. Try again.';
    }
    if (isAuthPopupTimeout(error)) {
        return 'Sign in timed out. If the login window is still open, finish signing in there. ' +
            'Otherwise allow popups for this site and try again.';
    }
    if (error && error.authPopupFailed === true) {
        return 'Sign in didn\'t finish - ' + errorText(error) + '. Try again.';
    }
    if (isSignInRequired(error)) {
        return 'Sign in to continue. If the login window doesn\'t open, allow popups for this site.';
    }
    return 'Failed to Authenticate with Genesys Cloud - ' + errorText(error);
}

function usePopupAuth() {
    return isInIframe() || getQueryParameters().usePopupAuth;
}

function isInIframe() {
    try {
        return window.self !== window.top;
    } catch (e) {
        // Cross-origin access to window.top throws
        return true;
    }
}

function errorText(error) {
    return error && error.message ? error.message : String(error);
}

function signInRequiredError(message) {
    const error = new Error(message);
    error.name = 'SignInRequiredError';
    return error;
}

function popupFailure(error) {
    const failure = error instanceof Error ? error : new Error(errorText(error));
    failure.authPopupFailed = true;
    return failure;
}

function isUnauthorized(error) {
    return !!error && error.status === 401;
}

// Storage can be blocked and throw, so these don't
function storageGet(key) {
    try {
        return localStorage.getItem(key);
    } catch (e) {
        return null;
    }
}

function storageSet(key, value) {
    try {
        localStorage.setItem(key, value);
        return true;
    } catch (e) {
        return false;
    }
}

function storageRemove(key) {
    try {
        localStorage.removeItem(key);
    } catch (e) {
        return;
    }
}

function parseJson(value) {
    try {
        return JSON.parse(value) || null;
    } catch (e) {
        return null;
    }
}

function readStoredAuthData() {
    return parseJson(storageGet(SDK_AUTH_STORAGE_KEY)) || {};
}

function loginWithStoredToken(client) {
    lateSignInUnclaimed = false;
    const authData = receivedAuthData || readStoredAuthData();
    const expired = authData.tokenExpiryTime && authData.tokenExpiryTime <= Date.now();
    if (!authData.accessToken || expired) {
        receivedAuthData = null;
        return Promise.reject(signInRequiredError('No stored access token'));
    }
    // The same token check platform-client-v2 runs before it logs in
    return Promise.resolve()
        .then(() => {
            client.setAccessToken(authData.accessToken);
            return client.callApi('/api/v2/tokens/me', 'GET', null, null, null, null, null,
                ['PureCloud OAuth'], ['application/json'], ['application/json']);
        })
        .catch(error => {
            // Only a 401 means the token is invalid, so keep it on other errors
            if (!isUnauthorized(error)) {
                const failure = error instanceof Error ? error : new Error(errorText(error));
                failure.authCheckFailed = true;
                throw failure;
            }
            receivedAuthData = null;
            client.setAccessToken(null);
            throw signInRequiredError('Stored access token is invalid');
        });
}

function loginWithPopup(client, clientId, redirectUrl) {
    // With no saved token, platform-client-v2 opens the popup straight from the click
    receivedAuthData = null;
    client.setAccessToken(null);
    sweepStalePopupKeys();
    supersedePopupAttempts();
    const nonce = createNonce();
    const attempt = { client, settle: null, stopListening: null, expireTimer: null, superseded: false };
    popupAttempts[nonce] = attempt;
    // Lets the popup recognize itself if it can't reach window.opener
    storageSet(POPUP_PENDING_KEY_PREFIX + nonce, String(Date.now()));
    attempt.stopListening = onStorageKey(POPUP_RESULT_KEY_PREFIX + nonce, result => receivePopupResult(nonce, result));

    return new Promise((resolve, reject) => {
        attempt.settle = error => {
            attempt.settle = null;
            if (error) {
                reject(error);
            } else {
                resolve();
            }
        };

        client.loginImplicitGrant(clientId, redirectUrl, {
            state: `${POPUP_STATE_PARAM}=${nonce}`,
            authPopupConfiguration: {
                usePopup: true,
                popupTimeout: AUTH_POPUP_TIMEOUT_MS,
                // Leave the popup open on timeout, so a slow sign in can still finish
                autoClosePopup: false
            }
        }).then(() => {
            endAttempt(nonce);
            settleAttempt(attempt);
        }, error => {
            if (isAuthPopupTimeout(error)) {
                attempt.expireTimer = setTimeout(() => endAttempt(nonce), LATE_SIGN_IN_WINDOW_MS);
            } else {
                endAttempt(nonce);
            }
            settleAttempt(attempt, popupFailure(error));
        });
    });
}

// A new sign in replaces earlier ones: their popups still close, but their results are dropped
function supersedePopupAttempts() {
    Object.keys(popupAttempts).forEach(nonce => {
        const attempt = popupAttempts[nonce];
        attempt.superseded = true;
        settleAttempt(attempt, popupFailure(new Error('Replaced by a newer sign in')));
    });
}

function settleAttempt(attempt, error) {
    if (attempt.settle) {
        attempt.settle(error);
    }
}

function endAttempt(nonce) {
    const attempt = popupAttempts[nonce];
    if (!attempt) {
        return;
    }
    delete popupAttempts[nonce];
    attempt.stopListening();
    clearTimeout(attempt.expireTimer);
    storageRemove(POPUP_PENDING_KEY_PREFIX + nonce);
    storageRemove(POPUP_RESULT_KEY_PREFIX + nonce);
}

function receivePopupResult(nonce, result) {
    const attempt = popupAttempts[nonce];
    if (!attempt || !result) {
        return false;
    }
    endAttempt(nonce);
    if (!result.accessToken && !attempt.superseded) {
        const description = result.error_description ? ` ${result.error_description}` : '';
        settleAttempt(attempt, popupFailure(new Error(`[${result.error || 'unknown_error'}]${description}`)));
        return true;
    }

    if (attempt.superseded) {
        return true;
    }

    receivedAuthData = {
        accessToken: result.accessToken,
        tokenExpiryTime: result.tokenExpiryTime,
        tokenExpiryTimeString: result.tokenExpiryTimeString
    };
    attempt.client.setAccessToken(result.accessToken);
    saveTokenExpiry(receivedAuthData);
    if (attempt.settle) {
        settleAttempt(attempt);
        return true;
    }

    // This attempt already timed out
    const callback = lateSignInCallback;
    lateSignInCallback = null;
    if (callback) {
        callback();
    } else {
        lateSignInUnclaimed = true;
    }
    return true;
}

// setAccessToken keeps the previous token's expiry, so we save the new one
function saveTokenExpiry(authData) {
    const stored = parseJson(storageGet(SDK_AUTH_STORAGE_KEY));
    if (!stored || stored.accessToken !== authData.accessToken) {
        return;
    }
    if (authData.tokenExpiryTime) {
        stored.tokenExpiryTime = authData.tokenExpiryTime;
        stored.tokenExpiryTimeString = authData.tokenExpiryTimeString;
    } else {
        delete stored.tokenExpiryTime;
        delete stored.tokenExpiryTimeString;
    }
    storageSet(SDK_AUTH_STORAGE_KEY, JSON.stringify(stored));
}

function onStorageKey(key, callback) {
    const listener = event => {
        if (event.key !== key) {
            return;
        }
        const value = parseJson(event.newValue);
        if (value) {
            callback(value);
        }
    };
    window.addEventListener('storage', listener);
    return () => window.removeEventListener('storage', listener);
}

function stopWatching() {
    lateSignInCallback = null;
}

// Removes keys left by popups that never finished (e.g. the page was closed)
function sweepStalePopupKeys() {
    const cutoff = Date.now() - (AUTH_POPUP_TIMEOUT_MS + LATE_SIGN_IN_WINDOW_MS);
    const stale = [];
    try {
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            let savedAt = null;
            let nonce = null;
            if (key && key.indexOf(POPUP_PENDING_KEY_PREFIX) === 0) {
                nonce = key.substring(POPUP_PENDING_KEY_PREFIX.length);
                savedAt = parseInt(localStorage.getItem(key), 10);
            } else if (key && key.indexOf(POPUP_RESULT_KEY_PREFIX) === 0) {
                nonce = key.substring(POPUP_RESULT_KEY_PREFIX.length);
                savedAt = (parseJson(localStorage.getItem(key)) || {}).savedAt;
            } else {
                continue;
            }
            if (popupAttempts[nonce]) {
                continue;
            }
            if (!(savedAt > cutoff)) {
                stale.push(key);
            }
        }
    } catch (e) {
        return;
    }
    stale.forEach(storageRemove);
}

function createNonce() {
    const bytes = new Uint8Array(16);
    window.crypto.getRandomValues(bytes);
    return Array.prototype.map.call(bytes, b => ('0' + b.toString(16)).slice(-2)).join('');
}

function getOpenerPopupApi() {
    try {
        const opener = window.opener;
        if (opener && opener !== window && opener[POPUP_OPENER_API]) {
            return opener[POPUP_OPENER_API];
        }
    } catch (e) {
        return null;
    }
    return null;
}

// When this page is the login popup's redirect, hands the result to the opener and closes
function handleAuthPopupLanding() {
    // The login popup is a top-level window
    if (isInIframe()) {
        return false;
    }
    const hash = window.location.hash || '';
    const hashParams = extractParams(hash.substring(1));
    // OAuth never repeats these, so a repeated one isn't our redirect
    const isSingle = name => hashParams[name] === undefined || typeof hashParams[name] === 'string';
    if (!isSingle('state') || !isSingle('access_token') || !isSingle('error') || !isSingle('expires_in') ||
        !isSingle('error_description')) {
        return false;
    }
    if (!hashParams.state || !(hashParams.access_token || hashParams.error)) {
        return false;
    }
    // The login page can encode the state twice
    const nonce = extractParams(safeDecode(hashParams.state))[POPUP_STATE_PARAM];
    if (!nonce || typeof nonce !== 'string') {
        return false;
    }
    const pendingKey = POPUP_PENDING_KEY_PREFIX + nonce;
    const openerApi = getOpenerPopupApi();
    let openerIsWaiting = false;
    try {
        openerIsWaiting = !!(openerApi && openerApi.isPending(nonce));
    } catch (e) {
        openerIsWaiting = false;
    }
    // Even with no window waiting (e.g. COOP), close rather than run the demo here
    const isWaitedFor = openerIsWaiting || storageGet(pendingKey) !== null;

    let result;
    if (hashParams.access_token) {
        result = { accessToken: hashParams.access_token };
        const expiresInSeconds = parseInt(hashParams.expires_in, 10);
        if (expiresInSeconds > 0) {
            result.tokenExpiryTime = Date.now() + expiresInSeconds * 1000;
            result.tokenExpiryTimeString = new Date(result.tokenExpiryTime).toUTCString();
        }
    } else {
        result = { error: hashParams.error, error_description: hashParams.error_description };
    }

    try {
        if (!isWaitedFor) {
            return true;
        }
        // Not the platform-client-v2 message: its listener doesn't check the state, so a replaced
        // popup could complete the newer sign in
        let delivered = false;
        try {
            delivered = !!(openerIsWaiting && openerApi.deliver(nonce, result));
        } catch (e) {
            delivered = false;
        }
        if (delivered) {
            storageRemove(pendingKey);
        } else {
            // The opener is out of reach (e.g. COOP); it listens for this key
            storageSet(POPUP_RESULT_KEY_PREFIX + nonce, JSON.stringify(Object.assign({ savedAt: Date.now() }, result)));
        }
    } finally {
        // close() can be refused, so also clear the token from the URL and stop the page
        window.close();
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
        if (typeof window.stop === 'function') {
            window.stop();
        }
    }
    return true;
}

function extractParams(paramStr) {
    let result = {};

    if (paramStr) {
        let params = paramStr.split('&');
        params.forEach(function(currParam) {
          if (currParam) {
              let paramTokens = currParam.split('=');
              let paramName = paramTokens[0];
              let paramValue = paramTokens[1];
              if (paramName) {
                  paramName = safeDecode(paramName);
                  paramValue = paramValue ? safeDecode(paramValue) : null;

                  if (!Object.prototype.hasOwnProperty.call(result, paramName)) {
                      result[paramName] = paramValue;
                  } else if (Array.isArray(result[paramName])) {
                      result[paramName].push(paramValue);
                  } else {
                      result[paramName] = [result[paramName], paramValue];
                  }
              }
          }
        });
    }

    return result;
}

function safeDecode(value) {
    try {
        return decodeURIComponent(value);
    } catch (e) {
        return value;
    }
}

function isTruthyParam(value) {
    if (value == null) {
        return false;
    }
    const normalized = String(value).toLowerCase();
    return normalized === 'true' || normalized === '1';
}

function hasPopupAuthParam(params) {
    return isTruthyParam(params.usePopupAuth) ||
        isTruthyParam(params.pcUsePopupAuth) ||
        isTruthyParam(params.gcUsePopupAuth);
}

function getQueryParameters() {
    const result = {
      gcHostOrigin: null,
      gcTargetEnv: null,
      pcEnvironment: null,
      usePopupAuth: false
    };
    if (window.location.hash && window.location.hash.indexOf('access_token') >= 0) {
      let oauthParams = extractParams(window.location.hash.substring(1));
      if (oauthParams && oauthParams.access_token && oauthParams.state) {
        // OAuth2 spec dictates this encoding
        // See: https://tools.ietf.org/html/rfc6749#appendix-B
        const queryParams = extractParams(unescape(oauthParams.state));
        result.gcHostOrigin = queryParams.gcHostOrigin;
        result.gcTargetEnv = queryParams.gcTargetEnv;
        result.pcEnvironment = queryParams.pcEnvironment;
      }
    }
    const queryParams = extractParams(window.location.search.substring(1));
    if (!result.gcHostOrigin) {
      result.gcHostOrigin = queryParams.gcHostOrigin;
    }
    if (!result.gcTargetEnv) {
      result.gcTargetEnv = queryParams.gcTargetEnv;
    }
    if (!result.pcEnvironment) {
      result.pcEnvironment = queryParams.pcEnvironment;
    }
    result.usePopupAuth = hasPopupAuthParam(queryParams);
    return result;
}

function computeState({ gcHostOrigin, gcTargetEnv, pcEnvironment }) {
    if (gcHostOrigin && gcTargetEnv) {
        return `gcHostOrigin=${gcHostOrigin}&gcTargetEnv=${gcTargetEnv}`;
    } else {
        return `pcEnvironment=${pcEnvironment}`;
    }
}
