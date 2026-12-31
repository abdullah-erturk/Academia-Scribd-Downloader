/**
 * Academia & Scribd Downloader
 * Background - Chrome / Chromium / Edge / Brave
 * @version 3.0
 *
 * Usa service_worker (Manifest V3 de Chrome).
 * I18n se carga desde libs/i18n.js mediante "importScripts".
 */

importScripts('libs/i18n.js');

// ─── URL & Filename Helpers ───────────────────────────────────────────────────
const KNOWN_DOC_EXTENSIONS = ['.pdf', '.docx', '.doc', '.pptx', '.ppt', '.xlsx', '.rtf', '.txt'];
const FILENAME_TTL_MS = 10 * 60 * 1000;

function isAllowedHttpUrl(rawUrl) {
    try {
        const parsed = new URL(rawUrl);
        return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch (e) {
        return false;
    }
}

function isAllowedDownloadUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl) return false;
    if (rawUrl.startsWith('data:application/pdf') || rawUrl.startsWith('blob:')) return true;
    return isAllowedHttpUrl(rawUrl);
}

function resolveFilename(rawName, url) {
    const safeName = (rawName || 'Document').replace(/[\\/?%*:|"<>\x00-\x1f]/g, '').trim() || 'Document';
    const lowerName = safeName.toLowerCase();
    if (KNOWN_DOC_EXTENSIONS.some(ext => lowerName.endsWith(ext))) {
        return safeName;
    }

    if (isAllowedHttpUrl(url)) {
        try {
            const pathname = new URL(url).pathname.toLowerCase();
            const matchedExt = KNOWN_DOC_EXTENSIONS.find(ext => pathname.endsWith(ext));
            if (matchedExt) return `${safeName}${matchedExt}`;
        } catch (e) { }
    }

    return `${safeName}.pdf`;
}

// ─── Expected Filenames (RAM + chrome.storage.session persistence with TTL) ──
const expectedFilenames = new Map();

function pruneExpectedFilenames() {
    const now = Date.now();
    for (const [key, entry] of expectedFilenames.entries()) {
        if (!entry || now - entry.ts > FILENAME_TTL_MS) {
            expectedFilenames.delete(key);
        }
    }
}

async function persistExpectedFilenames() {
    try {
        if (!chrome.storage?.session) return;
        const obj = {};
        for (const [key, entry] of expectedFilenames.entries()) {
            obj[key] = entry;
        }
        await chrome.storage.session.set({ expectedFilenames: obj });
    } catch (e) { }
}

function rememberFilename(url, filename) {
    pruneExpectedFilenames();
    expectedFilenames.set(url, { filename, ts: Date.now() });
    persistExpectedFilenames();
}

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
    if (item.byExtensionId !== chrome.runtime.id) return;

    pruneExpectedFilenames();
    const cached = expectedFilenames.get(item.url);
    if (cached) {
        expectedFilenames.delete(item.url);
        persistExpectedFilenames();
        suggest({ filename: cached.filename, conflictAction: 'uniquify' });
        return true;
    }

    // Fallback to chrome.storage.session if Service Worker restarted between download() and this event
    if (chrome.storage?.session) {
        chrome.storage.session.get(['expectedFilenames']).then((res) => {
            const stored = res?.expectedFilenames || {};
            const entry = stored[item.url];
            if (entry && entry.filename && (Date.now() - entry.ts <= FILENAME_TTL_MS)) {
                delete stored[item.url];
                chrome.storage.session.set({ expectedFilenames: stored }).catch(() => { });
                suggest({ filename: entry.filename, conflictAction: 'uniquify' });
            } else {
                suggest();
            }
        }).catch(() => suggest());
        return true;
    }
});

// ─── Estado persistente (Service Worker puede suspenderse en Chrome) ───────────
const DEFAULT_AUTOMATION_STATE = {
    tabId: null,
    sourceTabId: null,
    docUrl: null,
    docName: '',
    active: false,
    focusedForVerify: false
};

const StateManager = {
    get: async () => {
        try {
            const result = await chrome.storage.local.get(['automationState', 'language']);
            const state = { ...DEFAULT_AUTOMATION_STATE, ...(result.automationState || {}) };
            return { ...state, language: result.language || 'tr' };
        } catch (e) {
            return { ...DEFAULT_AUTOMATION_STATE, language: 'tr' };
        }
    },
    set: async (state) => {
        await chrome.storage.local.set({ automationState: { ...DEFAULT_AUTOMATION_STATE, ...state } });
    },
    patch: async (partial) => {
        const current = await StateManager.get();
        const { language, ...rest } = current;
        await StateManager.set({ ...rest, ...partial });
    },
    reset: async () => {
        await chrome.storage.local.set({ automationState: { ...DEFAULT_AUTOMATION_STATE } });
    }
};

function focusTabById(tabId) {
    if (!tabId) return;
    chrome.tabs.get(tabId, (tab) => {
        if (chrome.runtime.lastError || !tab) return;
        chrome.tabs.update(tabId, { active: true }, () => {
            if (chrome.runtime.lastError) return;
            if (tab.windowId) {
                chrome.windows.update(tab.windowId, { focused: true }, () => {
                    void chrome.runtime.lastError;
                });
            }
        });
    });
}

function isAutomationTabUrl(url) {
    return typeof url === 'string' && (url.includes('vdownloaders.com') || url.includes('ilide.info'));
}

// ─── Cleanup if user manually closes the automation tab ──────────────────────
chrome.tabs.onRemoved.addListener(async (closedTabId) => {
    const state = await StateManager.get();
    if (state.active && state.tabId === closedTabId) {
        await StateManager.reset();
        if (state.sourceTabId) {
            chrome.tabs.sendMessage(state.sourceTabId, {
                action: "autopilot_closed"
            }).catch(() => { });
        }
    }
});

// ─── Handlers de mensajes desde content.js ────────────────────────────────────
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (sender.id && sender.id !== chrome.runtime.id) return;

    // Chrome acepta captureVisibleTab con null (window actual)
    if (request.action === "capture_tab") {
        if (!sender.tab) {
            return sendResponse({ success: false, error: 'Missing sender tab' });
        }
        // Instant Active Check: Ensure the sender tab is still the active tab to prevent capturing other tabs
        chrome.tabs.query({ active: true, windowId: sender.tab.windowId }, (tabs) => {
            const activeTab = tabs[0];
            if (!activeTab || activeTab.id !== sender.tab.id) {
                console.warn('[SPD] Capture aborted: Sender tab is no longer active.');
                return sendResponse({ success: false, error: 'Tab is no longer active' });
            }
            chrome.tabs.captureVisibleTab(sender.tab.windowId, { format: "png" }, (dataUrl) => {
                if (chrome.runtime.lastError) {
                    sendResponse({ success: false, error: chrome.runtime.lastError.message });
                } else {
                    sendResponse({ success: true, image: dataUrl });
                }
            });
        });
        return true;
    }

    if (request.action === "fetch_image") {
        if (!isAllowedHttpUrl(request.url)) {
            sendResponse({ success: false, error: 'Invalid image URL protocol' });
            return false;
        }
        console.log('[SPD-DEBUG] Background fetching image:', request.url);
        fetch(request.url)
            .then(r => {
                if (!r.ok) throw new Error(`HTTP error! status: ${r.status}`);
                return r.blob();
            })
            .then(blob => {
                const reader = new FileReader();
                reader.onloadend = () => {
                    console.log('[SPD-DEBUG] Fetch success, data size:', reader.result.length);
                    sendResponse({ success: true, data: reader.result });
                };
                reader.onerror = () => {
                    sendResponse({ success: false, error: 'FileReader failed' });
                };
                reader.readAsDataURL(blob);
            })
            .catch(e => {
                console.warn('[SPD-DEBUG] Fetch failed:', request.url, e.message);
                sendResponse({ success: false, error: e.message });
            });
        return true;
    }

    if (request.action === "fetch_text") {
        if (!isAllowedHttpUrl(request.url)) {
            sendResponse({ success: false, error: 'Invalid text URL protocol' });
            return false;
        }
        console.log('[SPD-DEBUG] Background fetching text:', request.url);
        fetch(request.url)
            .then(r => {
                if (!r.ok) throw new Error(`HTTP error! status: ${r.status}`);
                return r.text();
            })
            .then(text => sendResponse({ success: true, data: text }))
            .catch(e => {
                console.warn('[SPD-DEBUG] Text fetch failed:', request.url, e.message);
                sendResponse({ success: false, error: e.message });
            });
        return true;
    }

    if (request.action === "validate_download") {
        if (!isAllowedHttpUrl(request.url)) {
            sendResponse({ valid: false, reason: 'Invalid URL protocol' });
            return false;
        }
        fetch(request.url, { method: 'HEAD' })
            .then(async response => {
                const type = response.headers.get('content-type');
                const length = response.headers.get('content-length');
                const size = length ? parseInt(length, 10) : null;

                const isValidType = type && (type.includes('pdf') || type.includes('octet') || type.includes('force-download'));
                // Si no hay content-length, chrome igual deja pasar (confiamos en content-type)
                const isValid = response.ok && (size === null ? isValidType : size > 2048);

                if (isValid) {
                    let chosenName = request.docName;
                    if (!chosenName || chosenName.trim().toLowerCase() === 'documento') {
                        const cd = response.headers.get('content-disposition') || '';
                        const cdMatch = cd.match(/filename\*=UTF-8''([^;]+)|filename="?([^";]+)"?/i);
                        if (cdMatch) {
                            try { chosenName = decodeURIComponent(cdMatch[1] || cdMatch[2]); } catch (e) { chosenName = cdMatch[1] || cdMatch[2]; }
                            chosenName = chosenName
                                .replace(/^ilide\.info[-_]+/i, '')
                                .replace(/[-_]pr_[a-f0-9]{12,}(?=\.[^.]+$|$)/i, '')
                                .replace(/[-_]+/g, ' ')
                                .trim();
                        }
                    }
                    const finalName = resolveFilename(chosenName || 'Scribd_Document', request.url);
                    rememberFilename(request.url, finalName);

                    const state = await StateManager.get();
                    // Deactivate automation but keep sourceTabId briefly so final step=4 relay reaches the panel
                    await StateManager.patch({ active: false, tabId: null, focusedForVerify: false });

                    chrome.downloads.download({ url: request.url, filename: finalName, saveAs: false });
                    sendResponse({ valid: true });

                    if (state.focusedForVerify && state.sourceTabId) {
                        focusTabById(state.sourceTabId);
                    }

                    // Auto-close automation tab if applicable
                    if (sender.tab && isAutomationTabUrl(sender.tab.url)) {
                        const tabToClose = sender.tab.id;
                        setTimeout(() => {
                            chrome.tabs.remove(tabToClose, () => { void chrome.runtime.lastError; });
                        }, 3000);
                    }
                } else {
                    await StateManager.patch({ active: false, tabId: null, focusedForVerify: false });
                    sendResponse({ valid: false, reason: `type=${type}, size=${size}` });
                }
            })
            .catch(async err => {
                await StateManager.patch({ active: false, tabId: null, focusedForVerify: false });
                sendResponse({ valid: false, reason: `Network Error: ${err.message}` });
            });
        return true;
    }

    if (request.action === "open_external_downloader") {
        const targetUrl = "https://scribd.vdownloaders.com/";
        chrome.tabs.create({ url: targetUrl, active: false }, async (newTab) => {
            if (chrome.runtime.lastError || !newTab) {
                sendResponse({ success: false, error: chrome.runtime.lastError?.message || 'Failed to open tab' });
                return;
            }
            await StateManager.set({
                docUrl: request.docUrl,
                docName: request.docName || '',
                active: true,
                tabId: newTab.id,
                sourceTabId: sender.tab?.id || null,
                focusedForVerify: false
            });
            sendResponse({ success: true, tabId: newTab.id });
        });
        return true;
    }

    if (request.action === "focus_autopilot_tab") {
        StateManager.get().then(async (state) => {
            if (state.active && state.tabId) {
                await StateManager.patch({ focusedForVerify: true });
                focusTabById(state.tabId);
                sendResponse({ success: true });
            } else {
                sendResponse({ success: false });
            }
        });
        return true;
    }

    if (request.action === "focus_source_tab") {
        StateManager.get().then(async (state) => {
            if (state.focusedForVerify && state.sourceTabId) {
                await StateManager.patch({ focusedForVerify: false });
                focusTabById(state.sourceTabId);
            }
            sendResponse({ success: true });
        });
        return true;
    }

    if (request.action === "relay_autopilot_step") {
        StateManager.get().then(async state => {
            if (request.type === 'error' || (request.type === 'success' && request.step >= 4)) {
                await StateManager.reset();
            }
            if (state.sourceTabId) {
                chrome.tabs.sendMessage(state.sourceTabId, {
                    action: "update_autopilot_ui",
                    step: request.step,
                    title: request.title,
                    status: request.status,
                    type: request.type,
                    help: request.help,
                    showTabBtn: !!request.showTabBtn
                }).catch(err => console.warn('[SPD] Relay failed:', err));
            }
        });
        return true;
    }

    if (request.action === "force_download" || request.action === "download_pdf") {
        const urlToDownload = request.url || request.dataUrl;
        if (!isAllowedDownloadUrl(urlToDownload)) {
            sendResponse({ success: false, error: 'Invalid download URL' });
            return false;
        }

        const startChromeDownload = () => {
            const rawName = request.docName || request.filename || 'Document';
            const finalName = resolveFilename(rawName, urlToDownload);

            // Only track HTTP(S) URLs for Content-Disposition override (avoid storing multi-MB data: URIs)
            if (isAllowedHttpUrl(urlToDownload)) {
                rememberFilename(urlToDownload, finalName);
            }

            chrome.downloads.download({
                url: urlToDownload,
                filename: finalName,
                saveAs: false
            }, async (downloadId) => {
                if (chrome.runtime.lastError) {
                    sendResponse({ success: false, error: chrome.runtime.lastError.message });
                } else {
                    sendResponse({ success: true, downloadId });
                    if (sender.tab && isAutomationTabUrl(sender.tab.url)) {
                        const state = await StateManager.get();
                        await StateManager.reset();
                        if (state.focusedForVerify && state.sourceTabId) {
                            focusTabById(state.sourceTabId);
                        }
                        const tabToClose = sender.tab.id;
                        setTimeout(() => {
                            chrome.tabs.remove(tabToClose, () => { void chrome.runtime.lastError; });
                        }, 3000);
                    }
                }
            });
        };

        // Pre-verify HTTP file availability with lightweight ranged GET (some servers return 404 on HEAD)
        if (request.action === "force_download" && isAllowedHttpUrl(urlToDownload)) {
            const controller = new AbortController();
            fetch(urlToDownload, {
                method: 'GET',
                headers: { 'Range': 'bytes=0-63' },
                signal: controller.signal
            })
                .then((res) => {
                    try { controller.abort(); } catch (e) {}
                    if (!res.ok && res.status !== 206 && res.status !== 416) {
                        sendResponse({ success: false, error: `HTTP ${res.status}` });
                        return;
                    }
                    startChromeDownload();
                })
                .catch((err) => {
                    if (err && err.name === 'AbortError') return;
                    sendResponse({ success: false, error: err.message });
                });
            return true;
        }

        startChromeDownload();
        return true;
    }
});

// ─── Puerto keepalive (chrome.runtime.onConnect) ──────────────────────────────
chrome.runtime.onConnect.addListener((port) => {
    if (port.name === 'spd-keepalive') {
        port.onDisconnect.addListener(() => { /* scan terminado, SW puede dormir */ });
    }
});

// ─── Listener de navegación: inyecta lógica de automatización ─────────────────
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
    if (changeInfo.status !== 'complete') return;

    const state = await StateManager.get();
    if (!state.active || tabId !== state.tabId) return;

    chrome.scripting.executeScript({
        target: { tabId },
        func: injectAutopilot,
        args: [state.docUrl, state.language, I18n, state.docName || '']
    }).catch(err => console.warn('[SPD] Script injection failed:', err));
});

// ─── Lógica del autopilot (se serializa y ejecuta en la pestaña destino) ──────
function injectAutopilot(urlToPaste, langCode, Translations, docName) {
    const currentUrl = window.location.href;
    const T = Translations[langCode]?.toast || Translations['tr'].toast;
    const VERIFY_FOCUS_DELAY_MS = 6500;
    const MAX_WAIT_MS = 90000;

    const updateStatusUI = (step, title, status, type = "info", customHelp = null, showTabBtn = false) => {
        // 1. Relay status to the source tab via background
        chrome.runtime.sendMessage({
            action: "relay_autopilot_step",
            step, title, status, type, help: customHelp, showTabBtn
        });

        // 2. Local UI inside the autopilot tab (CSP-safe DOM construction)
        let container = document.getElementById('spd-ui-root');
        if (!container) {
            const style = document.createElement('style');
            style.textContent = `
                #spd-ui-root { position: fixed; top: 20px; left: 50%; transform: translateX(-50%); z-index: 2147483647; font-family: system-ui, -apple-system, sans-serif; display: flex; flex-direction: column; gap: 8px; width: 380px; pointer-events: none; }
                .spd-toast { pointer-events: auto; background: rgba(20,20,24,0.98); backdrop-filter: blur(12px); border: 1px solid rgba(255,255,255,0.15); padding: 16px; border-radius: 12px; box-shadow: 0 12px 40px rgba(0,0,0,0.6); color: #fff; animation: spd-slide 0.4s cubic-bezier(0.2,0.8,0.2,1); display: flex; align-items: start; gap: 14px; position: relative; }
                .spd-icon { font-size: 22px; line-height: 1; margin-top: 2px; }
                .spd-content { flex: 1; }
                .spd-title { font-weight: 700; font-size: 14px; margin-bottom: 4px; display: block; letter-spacing: -0.01em; }
                .spd-status { font-size: 13px; opacity: 0.85; line-height: 1.4; color: #a1a1aa; font-weight: 500; }
                .spd-progress { height: 4px; background: rgba(255,255,255,0.1); border-radius: 2px; margin-top: 12px; overflow: hidden; }
                .spd-bar { height: 100%; background: #00e676; transition: width 0.5s ease; box-shadow: 0 0 10px rgba(0,230,118,0.5); }
                .spd-help { margin-top: 12px; font-size: 12px; background: rgba(255,82,82,0.1); border: 1px solid rgba(255,82,82,0.3); padding: 10px; border-radius: 6px; color: #ff8a80; line-height: 1.4; display: block; }
                .spd-close { position: absolute; top: 8px; right: 8px; background: transparent; border: none; color: rgba(255,255,255,0.3); cursor: pointer; font-size: 16px; line-height: 1; padding: 4px; }
                .spd-close:hover { color: #fff; }
                @keyframes spd-slide { from { transform: translateY(-20px); opacity: 0; } to { transform: translateY(0); opacity: 1; } }
            `;
            document.head.appendChild(style);
            container = document.createElement('div');
            container.id = 'spd-ui-root';
            document.body.appendChild(container);
        }

        const config = {
            info: { color: "#3b82f6", icon: "💎" },
            wait: { color: "#f59e0b", icon: "⏳" },
            success: { color: "#10b981", icon: "✨" },
            error: { color: "#ef4444", icon: "⚠️" }
        };
        const c = config[type] || config.info;
        const pct = Math.min(100, (step / 4) * 100);

        container.textContent = '';

        const toast = document.createElement('div');
        toast.className = 'spd-toast';

        const closeBtn = document.createElement('button');
        closeBtn.className = 'spd-close';
        closeBtn.type = 'button';
        closeBtn.textContent = '×';
        closeBtn.addEventListener('click', () => {
            const root = document.getElementById('spd-ui-root');
            if (root) root.remove();
        });

        const iconEl = document.createElement('div');
        iconEl.className = 'spd-icon';
        iconEl.textContent = c.icon;

        const contentEl = document.createElement('div');
        contentEl.className = 'spd-content';

        const titleEl = document.createElement('span');
        titleEl.className = 'spd-title';
        titleEl.style.color = c.color;
        titleEl.textContent = title;

        const statusEl = document.createElement('div');
        statusEl.className = 'spd-status';
        statusEl.textContent = status;

        contentEl.appendChild(titleEl);
        contentEl.appendChild(statusEl);

        if (type !== 'error') {
            const progressEl = document.createElement('div');
            progressEl.className = 'spd-progress';
            const barEl = document.createElement('div');
            barEl.className = 'spd-bar';
            barEl.style.width = `${pct}%`;
            progressEl.appendChild(barEl);
            contentEl.appendChild(progressEl);
        } else {
            const helpEl = document.createElement('div');
            helpEl.className = 'spd-help';
            helpEl.innerHTML = customHelp || T.error_damaged.help;
            contentEl.appendChild(helpEl);
        }

        toast.appendChild(closeBtn);
        toast.appendChild(iconEl);
        toast.appendChild(contentEl);
        container.appendChild(toast);
    };

    // === Full-page Cloudflare challenge detection (user-in-the-loop) ===
    const isCloudflareInterstitial = (
        document.title.includes('Just a moment') ||
        !!document.querySelector('#challenge-running, #challenge-form, #turnstile-wrapper, iframe[src*="challenges.cloudflare.com"]')
    ) && !document.getElementById('url') && !document.getElementById('btn-download');

    if (isCloudflareInterstitial) {
        updateStatusUI(1, T.verify.title, T.verify.desc, "wait", null, true);
        setTimeout(() => {
            // If page has not navigated away after grace period, bring tab to front for user verification
            const stillChallenged = (
                document.title.includes('Just a moment') ||
                !!document.querySelector('#challenge-running, #challenge-form, #turnstile-wrapper, iframe[src*="challenges.cloudflare.com"]')
            ) && !document.getElementById('url') && !document.getElementById('btn-download');
            if (stillChallenged) {
                const manualMsg = T.verify_manual || T.verify;
                updateStatusUI(1, manualMsg.title, manualMsg.desc, "wait", null, true);
                chrome.runtime.sendMessage({ action: "focus_autopilot_tab" });
            }
        }, VERIFY_FOCUS_DELAY_MS);
        return;
    }

    // === Fase final: ilide.info viewer ===
    if (currentUrl.includes('ilide.info')) {
        chrome.runtime.sendMessage({ action: "focus_source_tab" });
        updateStatusUI(3, T.analyzing.title, T.analyzing.desc, "wait");
        let attempts = 0;
        let found = false;
        const checkIframe = setInterval(() => {
            if (found) { clearInterval(checkIframe); return; }
            attempts++;
            const viewerFrame = document.querySelector('iframe[src*="viewer.html"], iframe[src*="file="]');
            const errorWrapper = document.querySelector('#errorContainer');
            if (errorWrapper && errorWrapper.offsetParent !== null) {
                clearInterval(checkIframe);
                found = true;
                const errDetected = T.error_detected || T.error_damaged;
                updateStatusUI(4, errDetected.title, errDetected.desc, "error");
                return;
            }
            if (viewerFrame) {
                try {
                    const urlParam = new URL(viewerFrame.src, window.location.href).searchParams.get('file');
                    if (urlParam) {
                        found = true;
                        clearInterval(checkIframe);
                        const directPdfUrl = new URL(decodeURIComponent(urlParam), viewerFrame.src).href;
                        let effectiveDocName = docName;
                        if (!effectiveDocName || effectiveDocName.trim().toLowerCase() === 'documento') {
                            const pageHeading = document.querySelector('h1, h2, h3, .doc-title');
                            const headingTxt = pageHeading ? pageHeading.innerText.trim() : '';
                            if (headingTxt && headingTxt.length > 2 && !/ilide|doc viewer/i.test(headingTxt)) {
                                effectiveDocName = headingTxt;
                            }
                        }
                        updateStatusUI(3, T.validating.title, T.validating.desc, "wait");
                        chrome.runtime.sendMessage({ action: "validate_download", url: directPdfUrl, docName: effectiveDocName }, (r) => {
                            if (r?.valid) {
                                updateStatusUI(4, T.success.title, T.success.desc, "success");
                            } else {
                                updateStatusUI(4, T.error_damaged.title, T.error_damaged.desc, "error", T.error_damaged.help);
                            }
                        });
                        return;
                    }
                } catch (e) { }
            }
            if (attempts > 30) {
                clearInterval(checkIframe);
                if (!found) updateStatusUI(4, T.error_timeout.title, T.error_timeout.desc, "error", T.error_damaged.help);
            }
        }, 1000);
        return;
    }

    // === Fase de espera en vDownloaders ===
    const bodyText = document.body.innerText || "";
    const isWaitPage = bodyText.includes('Please wait a moment') || bodyText.includes('ready in');
    const finalLink = document.getElementById('btn-download');

    if (isWaitPage || (finalLink?.href?.includes('ilide'))) {
        chrome.runtime.sendMessage({ action: "focus_source_tab" });
        updateStatusUI(3, T.wait.title, T.wait.desc, "wait");
        const startTime = Date.now();
        const checkTimer = setInterval(() => {
            const link = document.getElementById('btn-download');
            if (link?.href?.includes('ilide')) {
                clearInterval(checkTimer);
                updateStatusUI(3, T.redirect.title, T.redirect.desc, "success");
                link.target = "_self";
                link.removeAttribute('rel');
                window.location.href = link.href;
                return;
            }
            if (Date.now() - startTime > MAX_WAIT_MS) {
                clearInterval(checkTimer);
                updateStatusUI(4, T.error_timeout.title, T.error_timeout.desc, "error", T.error_damaged.help);
            }
        }, 500);
        return;
    }

    // === Fase 1: formulario de URL ===
    const input = document.getElementById('url') || document.querySelector('input[name="url"]');
    const stage1Btn = document.querySelector('button[type="submit"].btn-primary');

    if (input && stage1Btn && !document.querySelector('.cf-turnstile')) {
        chrome.runtime.sendMessage({ action: "focus_source_tab" });
        updateStatusUI(1, T.init.title, T.init.desc, "info");
        setTimeout(() => {
            input.focus();
            input.click();
            try {
                Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(input, urlToPaste);
            } catch (e) {
                input.value = urlToPaste;
            }
            input.dispatchEvent(new Event('input', { bubbles: true }));
            setTimeout(() => stage1Btn.click(), 500);
        }, 800);
        return;
    }

    // === Fase 2: botón de descarga + Cloudflare ===
    const downloadBtn = document.querySelector('button.btn-primary');
    const cloudflareBox = document.querySelector('.cf-turnstile');

    if (downloadBtn && !input) {
        if (cloudflareBox && cloudflareBox.offsetParent !== null) {
            updateStatusUI(2, T.verify.title, T.verify.desc, "wait", null, true);
            let verified = false;
            const startTime = Date.now();

            const focusTimer = setTimeout(() => {
                if (!verified) {
                    const manualMsg = T.verify_manual || T.verify;
                    updateStatusUI(2, manualMsg.title, manualMsg.desc, "wait", null, true);
                    chrome.runtime.sendMessage({ action: "focus_autopilot_tab" });
                }
            }, VERIFY_FOCUS_DELAY_MS);

            const checkLoop = setInterval(() => {
                const responseInput = document.querySelector('[name="cf-turnstile-response"]');
                if (responseInput?.value) {
                    verified = true;
                    clearTimeout(focusTimer);
                    clearInterval(checkLoop);
                    chrome.runtime.sendMessage({ action: "focus_source_tab" });
                    updateStatusUI(2, T.verify_done.title, T.verify_done.desc, "success");
                    setTimeout(() => downloadBtn.click(), 500);
                    return;
                }
                if (Date.now() - startTime > MAX_WAIT_MS) {
                    clearTimeout(focusTimer);
                    clearInterval(checkLoop);
                    updateStatusUI(4, T.error_timeout.title, T.error_timeout.desc, "error", T.error_damaged.help);
                }
            }, 800);
        } else {
            const directMsg = T.direct || T.verify_done;
            updateStatusUI(2, directMsg.title, directMsg.desc, "success");
            setTimeout(() => downloadBtn.click(), 1000);
        }
    }
}
