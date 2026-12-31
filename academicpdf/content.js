/**
 * Academia & Scribd Downloader
 * Content Script with i18n
 * @version 3.0
 */

// I18n loaded from libs/i18n.js




const AppState = {
  currentDocId: null,
  isProcessing: false,
  cachedName: null,
  cachedUrl: null,
  language: 'tr',
  activeBtnId: 'sdl-action-btn'
};

// ... Utils and PDFHandler (unchanged) ...
const Utils = {
  getDocumentId: () => {
    try {
      const url = window.location.href;
      if (url.includes('academia.edu')) {
        const match = url.match(/(\d+)\//);
        return match ? match[1] : 'academia_doc';
      }
      let match = url.match(/(?:doc|document|embeds|read|book|audiobook)\/(\d+)/);
      if (match) return match[1];
      const iosUrl = document.querySelector('meta[property="al:ios:url"]');
      if (iosUrl) {
        match = iosUrl.content.match(/scribd:\/\/doc\/(\d+)/);
        if (match) return match[1];
      }
      return null;
    } catch (e) { return null; }
  },
  isEmbedView: () => window.location.href.includes('/embeds/'),
  countPages: () => {
    const isAcademia = window.location.host.includes('academia.edu');
    if (isAcademia) {
      return document.querySelectorAll(".outer_page, .outer-page, [id^='outer_page_'], .page-container").length;
    }
    return document.querySelectorAll("div.outer_page_container div[id^='outer_page_']").length;
  },
  sendMessageAsync: (msg) => new Promise(resolve => {
    try {
      if (!chrome.runtime?.id) {
        console.warn('[SPD] Extension context invalidated (Reloaded).');
        return resolve({ success: false, error: 'Context invalidated' });
      }
      chrome.runtime.sendMessage(msg, response => {
        if (chrome.runtime.lastError) {
          resolve({ success: false, error: chrome.runtime.lastError.message });
        } else {
          resolve(response || {});
        }
      });
    } catch (e) {
      resolve({ success: false, error: e.message });
    }
  }),
  getJsPDF: () => {
    // En un content script de Chrome MV3, jsPDF UMD siempre elige la rama
    // GLOBAL porque typeof module y typeof exports son 'undefined' dentro
    // del scope léxico de la IIFE. Asignar window.module no las afecta.
    // jsPDF registra su clase en: globalThis.jspdf = { jsPDF: class JsPDF... }
    if (window.jspdf?.jsPDF) return window.jspdf.jsPDF;
    if (globalThis.jspdf?.jsPDF) return globalThis.jspdf.jsPDF;

    // Fallbacks por si alguna versión del bundle usa una clave distinta
    if (window.jspdf?.default) return window.jspdf.default;

    // Algunas builds antiguas exponían la clase directamente como window.jsPDF
    if (typeof window.jsPDF === 'function') return window.jsPDF;

    return null;
  },
  getCleanFilename: () => {
    const isGenericTitle = (str) => {
      if (!str) return true;
      const s = str.trim().toLowerCase();
      return s.length <= 3 || ['documento', 'document', 'scribd', 'academia', 'academia.edu', 'embeds', 'read', 'content', 'pdf', 'untitled'].includes(s);
    };

    try {
      // 1. Check cache first (essential for embed views)
      if (!isGenericTitle(AppState.cachedName)) {
        return AppState.cachedName;
      }

      // 2. JSON-LD (Scan all blocks; preserves exact Unicode/Turkish/Arabic title on main pages)
      const ldScripts = document.querySelectorAll('script[type="application/ld+json"]');
      for (const ldJson of ldScripts) {
        try {
          const parsed = JSON.parse(ldJson.innerText);
          const items = Array.isArray(parsed) ? parsed : (parsed['@graph'] ? [parsed, ...parsed['@graph']] : [parsed]);
          for (const item of items) {
            if (!item || typeof item !== 'object') continue;
            const type = String(item['@type'] || '').toLowerCase();
            if (type === 'organization' || type === 'website' || type === 'breadcrumblist') continue;
            const raw = item.name || item.headline;
            const cleaned = raw ? sanitizeFilename(raw) : '';
            if (!isGenericTitle(cleaned)) {
              console.log('[SPD] Title from JSON-LD:', cleaned);
              return cleaned;
            }
          }
        } catch (e) { }
      }

      // 3. Metadata tags (Best cross-platform Unicode title)
      const metaTags = [
        document.querySelector('meta[property="og:title"]'),
        document.querySelector('meta[name="twitter:title"]'),
        document.querySelector('meta[name="title"]')
      ].filter(Boolean);
      for (const metaTitle of metaTags) {
        if (metaTitle.content && metaTitle.content.trim()) {
          const cleaned = sanitizeFilename(
            metaTitle.content
              .replace(/[\s-·•|]*Scribd[\s-·•|]*/gi, ' ')
              .replace(/[\s-·•|]*Academia\.edu[\s-·•|]*/gi, ' ')
              .replace(/Read online for free/gi, '')
              .replace(/\(PDF\)/gi, '')
              .trim()
          );
          if (!isGenericTitle(cleaned)) {
            console.log('[SPD] Title from meta:', cleaned);
            return cleaned;
          }
        }
      }

      // 4. Academia.edu Title Detection
      if (window.location.host.includes('academia.edu')) {
        const acadSelectors = ['h1', '.work-title', '[data-testid="work-title"]', '.js-work-title'];
        for (const sel of acadSelectors) {
          const el = document.querySelector(sel);
          const txt = el ? sanitizeFilename(el.innerText) : '';
          if (!isGenericTitle(txt)) return txt;
        }
      }

      // 5. Scribd Title Detection - DOM selectors (preserves real Unicode title)
      const selectors = [
        '.doc_title',
        'h1.title',
        'h1[class*="FEwI7T"]',
        '[data-e2e="doc_page_title"]',
        '.document_title',
        '.header-title',
        'span.title_text',
        '.doc_name',
        'h1',
        '.title'
      ];
      
      for (const selector of selectors) {
        const el = document.querySelector(selector);
        const txt = el ? sanitizeFilename(el.innerText) : '';
        if (!isGenericTitle(txt)) {
          console.log('[SPD] Title from selector:', selector, txt);
          return txt;
        }
      }

      // 6. URL Slug fallback (both Scribd & Academia)
      try {
        const url = window.location.href;
        const slugMatch = url.match(/\/document\/\d+\/([^\/?#]+)/)
          || url.match(/\/doc\/\d+\/([^\/?#]+)/)
          || url.match(/academia\.edu\/\d+\/([^\/?#]+)/);
        if (slugMatch && slugMatch[1]) {
          const slug = sanitizeFilename(decodeURIComponent(slugMatch[1]).replace(/[_-]/g, ' '));
          if (!isGenericTitle(slug)) {
            console.log('[SPD] Title from slug:', slug);
            return slug;
          }
        }
      } catch (e) { }
      
      // 7. document.title fallback
      let docTitle = document.title || "documento";
      docTitle = docTitle.replace(/[\s-·•|]*Scribd[\s-·•|]*/gi, ' ')
                        .replace(/Read online for free/gi, '')
                        .replace(/Lea en línea gratis/gi, '')
                        .replace(/[\s-·•|]*Academia\.edu[\s-·•|]*/gi, ' ')
                        .replace(/\(PDF\)/gi, '')
                        .trim();
      
      const finalName = sanitizeFilename(docTitle);
      console.log('[SPD] Fallback title:', finalName);
      return !isGenericTitle(finalName) ? finalName : "documento";
    } catch (e) { return `documento_${Date.now()}`; }
  },
  saveDocName: (id, name, fullUrl) => {
    if (!id) return;
    const data = {};
    if (name) data[`doc_${id}`] = name;
    if (fullUrl) data[`url_${id}`] = fullUrl;
    chrome.storage.local.set(data);
  },
  loadDocData: (id) => {
    return new Promise(resolve => {
      chrome.storage.local.get([`doc_${id}`, `url_${id}`], (result) => {
        resolve({ name: result[`doc_${id}`] || null, fullUrl: result[`url_${id}`] || null });
      });
    });
  },
  hydrateLazyImages: (container) => {
    const imgs = Array.from(container.querySelectorAll('img, .absimg'));
    for (const img of imgs) {
      const lazySrc = img.getAttribute('orig') || img.dataset.lazy || img.dataset.src;
      if (lazySrc && (!img.src || img.src.includes('clear.alpha.png') || img.src.startsWith('data:image/gif'))) {
        img.src = lazySrc;
      }
    }
  },
  waitForImages: async (container) => {
    // Specifically target Scribd's lazy images (.absimg) and regular imgs
    Utils.hydrateLazyImages(container);
    const imgs = Array.from(container.querySelectorAll('img, .absimg'));
    console.log(`[SPD-DEBUG] Waiting for ${imgs.length} images...`);
    
    const promises = imgs.map(img => {
      if (img.complete && img.naturalHeight !== 0) {
        return typeof img.decode === 'function' ? img.decode().catch(() => {}) : Promise.resolve();
      }
      return new Promise(resolve => {
        const done = () => {
          if (img.naturalHeight > 0 || img.tagName === 'DIV') resolve();
          else setTimeout(resolve, 400);
        };
        img.onload = done;
        img.onerror = done;
        // Safety timeout for individual images
        setTimeout(resolve, 5000);
      });
    });
    await Promise.all(promises);
  },
  rasterizeSvgToPng: (svgDataUrl, width, height) => {
    return new Promise((resolve) => {
      if (!svgDataUrl) return resolve(null);
      const img = new Image();
      img.onload = () => {
        try {
          const baseW = Math.round(width || img.naturalWidth || 900);
          const baseH = Math.round(height || img.naturalHeight || 1273);
          const scale = Math.min(2, 2400 / Math.max(baseW, baseH, 1));
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(baseW * scale));
          canvas.height = Math.max(1, Math.round(baseH * scale));
          const ctx = canvas.getContext('2d');
          // Keep background transparent so underlying/overlay layers composite cleanly
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL('image/png'));
        } catch (e) {
          console.warn('[SPD-DEBUG] SVG->PNG rasterize failed:', e);
          resolve(null);
        }
      };
      img.onerror = () => resolve(null);
      img.src = svgDataUrl;
    });
  },
  inlineObjectSvgs: async (container) => {
    console.log('[SPD-DEBUG] Rasterizing SVG objects with DOM parser:', container);
    const objects = Array.from(container.querySelectorAll('object[data*=".svg"]'));
    for (const obj of objects) {
      try {
        const url = obj.data;
        if (!url) continue;
        const objRect = obj.getBoundingClientRect();
        console.log('[SPD-DEBUG] Fetching SVG:', url);
        const response = await Utils.sendMessageAsync({ action: "fetch_text", url: url });
        if (response.success && response.data) {
          const parser = new DOMParser();
          const svgDoc = parser.parseFromString(response.data, 'image/svg+xml');
          const svgRoot = svgDoc.documentElement;
          if (svgRoot && svgRoot.tagName.toLowerCase() === 'svg') {
            if (objRect.width > 0 && objRect.height > 0) {
              const curW = svgRoot.getAttribute('width') || '';
              const curH = svgRoot.getAttribute('height') || '';
              if (!curW || curW.includes('%')) svgRoot.setAttribute('width', String(Math.round(objRect.width)));
              if (!curH || curH.includes('%')) svgRoot.setAttribute('height', String(Math.round(objRect.height)));
            }
          }
          
          // Preload images inside the SVG document
          const internalImages = Array.from(svgDoc.querySelectorAll('image, img'));
          for (const imgEl of internalImages) {
            let src = imgEl.getAttribute('href') || imgEl.getAttribute('xlink:href') || imgEl.getAttribute('src');
            if (src && !src.startsWith('data:')) {
              // Resolve relative to the SVG's location
              const absUrl = new URL(src, url).href;
              console.log('[SPD-DEBUG] Preloading internal SVG image:', absUrl);
              const imgRes = await Utils.sendMessageAsync({ action: "fetch_image", url: absUrl });
              if (imgRes.success && imgRes.data) {
                imgEl.setAttribute('href', imgRes.data);
                imgEl.setAttribute('xlink:href', imgRes.data);
                if (imgEl.tagName.toLowerCase() === 'img') imgEl.src = imgRes.data;
              }
            }
          }

          const serializer = new XMLSerializer();
          const updatedSvgText = serializer.serializeToString(svgDoc);
          const base64Svg = btoa(unescape(encodeURIComponent(updatedSvgText)));
          const svgDataUrl = `data:image/svg+xml;base64,${base64Svg}`;
          // Convert SVG to transparent 2x PNG so html2canvas renders logos & table borders reliably
          const pngDataUrl = await Utils.rasterizeSvgToPng(svgDataUrl, objRect.width, objRect.height);

          const imgEl = document.createElement('img');
          imgEl.src = pngDataUrl || svgDataUrl;
          imgEl.setAttribute('width', obj.width || obj.getAttribute('width') || (objRect.width ? String(Math.round(objRect.width)) : '100%'));
          imgEl.setAttribute('height', obj.height || obj.getAttribute('height') || (objRect.height ? String(Math.round(objRect.height)) : '100%'));
          imgEl.style.cssText = obj.style.cssText;
          imgEl.className = obj.className;
          
          obj.parentNode.replaceChild(imgEl, obj);
          console.log('[SPD-DEBUG] Rasterized SVG to PNG successfully.');
        }
      } catch (e) {
        console.error('[SPD-DEBUG] SVG rasterization failed:', e);
      }
    }
  },
  preloadExternalImages: async (container) => {
    const currentOrigin = window.location.origin;
    console.log('[SPD-DEBUG] Starting aggressive image preload on:', container);

    const processElement = async (el) => {
      // 1. Handle Tag-based images
      const tagName = el.tagName?.toLowerCase();
      if (tagName === 'img' || tagName === 'image') {
        try {
          let src = '';
          if (tagName === 'image') {
            src = el.getAttribute('href') || el.getAttribute('xlink:href');
          } else {
            src = el.currentSrc || el.src;
          }

          if (src && !src.startsWith('data:') && !src.startsWith('blob:')) {
            const url = new URL(src, window.location.href);
            if (url.origin !== currentOrigin) {
              console.log('[SPD-DEBUG] Fetching cross-origin image:', src);
              const response = await Utils.sendMessageAsync({ action: "fetch_image", url: src });
              if (response.success && response.data) {
                if (tagName === 'image') {
                  el.setAttribute('href', response.data);
                  el.setAttribute('xlink:href', response.data);
                  console.log('[SPD-DEBUG] Updated SVG <image> with Base64');
                } else {
                  let finalSrc = response.data;
                  if (finalSrc.startsWith('data:image/svg+xml')) {
                    const elRect = el.getBoundingClientRect();
                    const pngSrc = await Utils.rasterizeSvgToPng(finalSrc, elRect.width, elRect.height);
                    if (pngSrc) finalSrc = pngSrc;
                  }
                  el.src = finalSrc;
                  console.log('[SPD-DEBUG] Updated <img> with Base64');
                }
              } else {
                console.warn('[SPD-DEBUG] Fetch failed for:', src, response.error);
              }
            }
          }
        } catch (e) { }
      }

      // 2. Handle CSS background-images
      try {
        const style = window.getComputedStyle(el);
        const bg = style.backgroundImage;
        if (bg && bg.startsWith('url(')) {
          let src = bg.match(/url\((['"]?)(.*?)\1\)/)?.[2];
          if (src && !src.startsWith('data:') && !src.startsWith('blob:')) {
            const url = new URL(src, window.location.href);
            if (url.origin !== currentOrigin) {
              console.log('[SPD-DEBUG] Fetching cross-origin BG:', src);
              const response = await Utils.sendMessageAsync({ action: "fetch_image", url: src });
              if (response.success && response.data) {
                el.style.backgroundImage = `url("${response.data}")`;
                console.log('[SPD-DEBUG] Updated BG with Base64');
              }
            }
          }
        }
      } catch (e) { }

      // 3. Traverse Shadow DOM if present (TreeWalker already visits regular children)
      if (el.shadowRoot) {
        await traverse(el.shadowRoot);
      }
    };

    const traverse = async (root) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let node = walker.nextNode();
      while (node) {
        await processElement(node);
        node = walker.nextNode();
      }
    };

    await traverse(container);
    console.log('[SPD-DEBUG] Preload finished.');
  }
};

const PDFHandler = {
  init: () => {
    const JsPDF = Utils.getJsPDF();
    if (!JsPDF) throw new Error("Librería PDF no cargada. Recarga la página (F5) o reinstala la extensión.");
    const doc = new JsPDF({ orientation: 'p', unit: 'pt', format: 'a4', compress: true });
    // Use a custom flag to manage the first page instead of immediate deletion
    doc.spdFirstPage = true;
    return doc;
  },
  // Rasterizes SVG / WebP / arbitrary image data URLs into high-res JPEG for jsPDF compatibility
  rasterizeImageDataUrl: (dataUrl, targetW = 1240, targetH = 1754) => {
    return new Promise((resolve) => {
      if (!dataUrl || typeof dataUrl !== 'string') return resolve(null);
      const img = new Image();
      img.onload = () => {
        try {
          const natW = img.naturalWidth || targetW;
          const natH = img.naturalHeight || targetH;
          if (!natW || !natH) return resolve(null);
          const scale = Math.min(2, 2400 / Math.max(natW, natH, 1));
          const w = Math.max(1, Math.round(natW * Math.max(1, scale)));
          const h = Math.max(1, Math.round(natH * Math.max(1, scale)));
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL('image/jpeg', 0.92));
        } catch (e) {
          console.warn('[SPD] Rasterize failed:', e);
          resolve(null);
        }
      };
      img.onerror = () => resolve(null);
      img.src = dataUrl;
    });
  },
  // Recibe el data-URL ya renderizado por html2canvas (recortado al elemento).
  // No necesita img.onload porque el data-URL ya está listo.
  addPageFromCanvas: async (doc, dataUrl, rect) => {
    if (!dataUrl || dataUrl.length < 100) return;

    const A4_W = 595.28; const A4_H = 841.89;
    const sw = Math.max(1, rect.width); const sh = Math.max(1, rect.height);

    // jsPDF only accepts PNG or JPEG reliably; rasterize SVG / WebP / other formats first
    let safeDataUrl = dataUrl;
    const isPng = safeDataUrl.startsWith('data:image/png');
    const isJpeg = safeDataUrl.startsWith('data:image/jpeg') || safeDataUrl.startsWith('data:image/jpg');
    if (!isPng && !isJpeg) {
      safeDataUrl = await PDFHandler.rasterizeImageDataUrl(safeDataUrl, sw * 2, sh * 2);
      if (!safeDataUrl) return;
    }

    if (doc.spdFirstPage) {
      doc.spdFirstPage = false;
    } else {
      doc.addPage([A4_W, A4_H]);
    }

    const scale = (A4_W - 20) / sw; const printH = sh * scale; const printW = A4_W - 20;
    const imgFormat = safeDataUrl.startsWith('data:image/png') ? 'PNG' : 'JPEG';

    if (printH <= A4_H) {
      const posY = (A4_H - printH) / 2;
      doc.addImage(safeDataUrl, imgFormat, 10, posY, printW, printH, undefined, 'SLOW');
    } else {
      const scaleH = (A4_H - 20) / sh; const printW_H = sw * scaleH; const posX = (A4_W - printW_H) / 2;
      doc.addImage(safeDataUrl, imgFormat, posX, 10, printW_H, A4_H - 20, undefined, 'SLOW');
    }
  }
};

async function captureElementWithHtml2Canvas(element) {
  if (typeof html2canvas !== 'function') {
    throw new Error('html2canvas no disponible. Recarga la extensión (F5).');
  }
  if (document.fonts && document.fonts.ready) {
    try { await document.fonts.ready; } catch (e) {}
  }
  const isScribd = window.location.host.includes('scribd.com');
  const canvas = await html2canvas(element, {
    useCORS: true,
    allowTaint: false,
    scale: window.devicePixelRatio || 1,
    backgroundColor: '#ffffff',
    logging: false,
    onclone: (clonedDoc) => {
      if (!isScribd) return;
      // Fix html2canvas bug: thick solid bars on scaled Scribd text-decoration underlines
      const fixStyle = clonedDoc.createElement('style');
      fixStyle.textContent = `
        .outer_page a,
        .outer_page span,
        .outer_page .a,
        .outer_page .text_layer * {
          text-decoration: none !important;
          text-decoration-line: none !important;
        }
      `;
      clonedDoc.head.appendChild(fixStyle);
    },
    // Fix for CSP error: ignore script tags completely to avoid cloning them into the iframe
    ignoreElements: (el) => {
      if (el.tagName === 'SCRIPT' || el.tagName === 'NOSCRIPT' || el.tagName === 'IFRAME') return true;
      
      const cls = el.className || "";
      const id = el.id || "";
      return id === 'sdl-overlay' || 
             id === 'spd-clean-style' || 
             (typeof cls === 'string' && (
               cls.includes('outline--toggle') || 
               cls.includes('js-outline-toggle') || 
               cls.includes('Sticky') || 
               cls.includes('fixed') || 
               cls.includes('Floating') ||
               cls.includes('SignupBar') ||
               cls.includes('ds-signup-banner') ||
               cls.includes('toolbar_drop') ||
               cls.includes('global_header') ||
               cls.includes('mobile_overlay') ||
               cls.includes('promo_banner')
             ));
    }
  });
  // Switch to JPEG 0.75 for better memory handling in image-heavy documents
  return canvas.toDataURL('image/jpeg', 0.75);
}

/**
 * Pause capture while the document tab is hidden so no foreign tab leaks into PDF.
 */
async function ensureVisible(fname) {
  if (!document.hidden) return;

  const I18nSafe = window.I18n || {};
  const overlayT = I18nSafe[AppState.language]?.overlay || I18nSafe.tr?.overlay || {};
  const pauseText = overlayT.feedback_pause || '⚠️ PAUSE';
  const fallbackLoading = overlayT.states?.loading || 'Loading...';

  const prevBtn = document.querySelector('#sdl-overlay .sdl-scanning') || document.getElementById(AppState.activeBtnId);
  const titleEl = prevBtn ? (prevBtn.querySelector('.sdl-btn-title') || prevBtn.querySelector('span:first-child')) : null;
  const prevText = titleEl ? titleEl.innerText : fallbackLoading;
  const prevDocTitle = document.title;

  Interface.updateState('loading', pauseText);
  document.title = pauseText;

  await new Promise(resolve => {
    const handler = () => {
      if (!document.hidden) {
        document.removeEventListener('visibilitychange', handler);
        resolve();
      }
    };
    document.addEventListener('visibilitychange', handler);
  });

  document.title = fname ? fname.substring(0, 40) : (prevDocTitle || "Academia & Scribd");
  Interface.updateState('loading', prevText);
  await new Promise(r => setTimeout(r, 600)); // settle time for reflow
}

/**
 * Tiled Browser Capture
 * Captures an element in multiple segments via chrome.tabs.captureVisibleTab
 * to prevent resolution loss or text cutting caused by page shrinking.
 */
async function captureElementTiled(element, fname = '') {
  const rect = element.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const viewportH = window.innerHeight;
  const viewportW = window.innerWidth;
  
  // Create a master canvas to stitch parts
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(rect.width * dpr));
  canvas.height = Math.max(1, Math.round(rect.height * dpr));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // Deep Cleanup for Academia - Hidden elements during browser capture
  const runDeepCleanup = () => {
    const isAcademia = window.location.host.includes('academia.edu');
    const selectors = isAcademia 
      ? [
          '.outline', '#outline', '.outline--wrapper', '.js-outline-wrapper', '.outline--container', 
          '.sidebar', '.js-sidebar', '.left-rail--container', '.right-rail--container',
          '.outline--toggle', '.js-outline-toggle', 'aside', '.js-tc-loswp--outline-toggle',
          '.page-navigation-floating-bar', '.safe-sticky-ctas--container', '[class*="outline"]',
          '[id*="outline"]', '[class*="sidebar"]', '[id*="sidebar"]', 'div[class*="sticky"]', 
          'div[class*="fixed"]', 'div[class*="Floating"]', '.TopNav-cls1', '.StickyContainer',
          '.floating-badges', '.js-floating-badges', '.js-page-progress', '.floating-badges__badge',
          '.js-floating-outline-toggle', '.ungated-pdf-viewer-panel__secondary-ctas-container',
          '.ungated-variant__left-panel', '#preact-border-shadow-host'
        ]
      : ['.toolbar_drop', '.global_header', '.mobile_overlay', '.promo_banner'];

    selectors.forEach(s => {
      try {
        const elements = document.querySelectorAll(s);
        elements.forEach(el => {
          if (el.id === 'sdl-overlay' || el.closest('#sdl-overlay')) return;
          el.style.setProperty('display', 'none', 'important');
          el.style.setProperty('visibility', 'hidden', 'important');
          el.style.setProperty('opacity', '0', 'important');
          el.style.setProperty('z-index', '-9999', 'important');
          el.style.setProperty('pointer-events', 'none', 'important');
          // Force layout recalculation if possible
          el.classList.add('spd-force-hide');
        });
      } catch (e) {}
    });
  };
  
  // Helper to hide overlay during captures (using multiple methods for safety)
  const toggleOverlay = (show) => {
    const overlay = document.getElementById('sdl-overlay');
    if (overlay) {
      if (show) {
        overlay.style.display = 'flex';
        overlay.style.visibility = 'visible';
        overlay.style.opacity = '1';
      } else {
        overlay.style.display = 'none';
        overlay.style.visibility = 'hidden';
        overlay.style.opacity = '0';
      }
    }
  };

  const totalHeight = rect.height;
  let capturedHeight = 0;
  let anyTileCaptured = false;
  let lastCaptureTime = 0;
  const scroller = (!window.location.host.includes('academia.edu'))
    ? document.querySelector('.document_scroller')
    : null;
  const useElementScroller = !!(scroller && scroller.scrollHeight > scroller.clientHeight);
  
  // Calculate segments
  while (capturedHeight < totalHeight - 1) {
    const remaining = totalHeight - capturedHeight;
    const scrollerRect = useElementScroller ? scroller.getBoundingClientRect() : null;
    const clipTop = scrollerRect ? Math.max(0, scrollerRect.top) : 0;
    const clipBottom = scrollerRect ? Math.min(viewportH, scrollerRect.bottom) : viewportH;
    const visibleAreaH = Math.max(100, clipBottom - clipTop);

    // Position the target slice (capturedHeight) right at clipTop
    const curRect = element.getBoundingClientRect();
    const desiredScrollDelta = (curRect.top - clipTop) + capturedHeight;
    if (useElementScroller) {
      scroller.scrollTop += desiredScrollDelta;
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    } else {
      window.scrollBy(0, desiredScrollDelta);
    }
    await new Promise(r => setTimeout(r, 350)); // Settle time
    
    // Critical Instant Check: If user switched tabs during settle time, wait here
    if (document.hidden) await ensureVisible(fname);
    
    runDeepCleanup(); // Clear Academia sidebars again just before capture
    toggleOverlay(false);

    // Respect Chrome's MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND (2/sec)
    const elapsed = Date.now() - lastCaptureTime;
    const waitMs = Math.max(100, 560 - elapsed);
    await new Promise(r => setTimeout(r, waitMs));

    let res = await Utils.sendMessageAsync({ action: 'capture_tab' });
    if (!res.success && res.error && res.error.includes('MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND')) {
      await new Promise(r => setTimeout(r, 650));
      res = await Utils.sendMessageAsync({ action: 'capture_tab' });
    }
    lastCaptureTime = Date.now();
    toggleOverlay(true);
    
    let sliceHeight = Math.min(visibleAreaH, remaining);

    if (res.success && res.image) {
      anyTileCaptured = true;
      await new Promise(resolve => {
        const img = new Image();
        img.onload = () => {
          const freshRect = element.getBoundingClientRect();
          const scaleX = img.width / window.innerWidth;
          const scaleY = img.height / window.innerHeight;

          const sliceTopOnScreen = freshRect.top + capturedHeight;
          const visibleTop = Math.max(clipTop, sliceTopOnScreen);
          const visibleBottom = Math.min(clipBottom, freshRect.bottom);
          const actualVisibleH = Math.min(remaining, Math.max(0, visibleBottom - visibleTop));

          if (actualVisibleH > 1) {
            const sx = Math.max(0, Math.round(freshRect.left * scaleX));
            const sy = Math.max(0, Math.round(visibleTop * scaleY));
            const sw = Math.min(img.width - sx, Math.round(freshRect.width * scaleX));
            const sh = Math.min(img.height - sy, Math.round(actualVisibleH * scaleY));
            const dstY = Math.round(capturedHeight * dpr);
            const dstH = Math.round(actualVisibleH * dpr);

            if (sw > 0 && sh > 0) {
              ctx.drawImage(img, sx, sy, sw, sh, 0, dstY, canvas.width, dstH);
            }
            sliceHeight = actualVisibleH;
          }
          resolve();
        };
        img.onerror = resolve;
        img.src = res.image;
      });
    } else {
      console.warn('[SPD] Tiled chunk capture failed:', res.error);
      break;
    }
    
    if (sliceHeight <= 1) break;
    capturedHeight += sliceHeight;
  }

  if (!anyTileCaptured) {
    throw new Error('capture_tab failed for all tiles');
  }
  
  return canvas.toDataURL('image/jpeg', 0.85);
}

async function executeHQScan(mode = 'quality') {
  if (AppState.isProcessing) return;
  AppState.isProcessing = true;

  // Robust Fallback for HQ Scan states
  const FallbackStates = { loading: "Preparing scan...", saving: "Generating PDF...", success: "PDF Saved!", error: "Error: " };
  const I18nSafe = window.I18n || { tr: { overlay: { states: FallbackStates } } };
  const T = (I18nSafe[AppState.language]?.overlay?.states) || I18nSafe.tr?.overlay?.states || FallbackStates;

  const activeBtnEl = document.getElementById(AppState.activeBtnId) || document.getElementById('sdl-action-btn');
  if (activeBtnEl) activeBtnEl.classList.add('sdl-scanning');

  // Utilidad de zoom cross-browser: Chrome soporta `zoom`, Firefox requiere `transform:scale`
  const isFirefox = navigator.userAgent.includes('Firefox');
  const resetZoom = () => {
    if (isFirefox) {
      const scroller = document.querySelector('.document_scroller') || document.body;
      scroller.style.transform = '';
      scroller.style.transformOrigin = '';
    } else {
      document.body.style.zoom = '';
    }
  };

  // ─── SW Keepalive ─────────────────────────────────────────────────────────────
  // En Chrome MV3, el Service Worker se suspende ~30s después de quedar inactivo.
  // Abrimos un puerto persistente durante el scan para mantenerlo despierto,
  // evitando que los mensajes capture_tab lleguen a un SW dormido y fallen.
  function openSWKeepalive() {
    try {
      if (!chrome.runtime?.id) return null;
      const port = chrome.runtime.connect({ name: 'spd-keepalive' });
      let isDisconnected = false;
      
      const interval = setInterval(() => {
        try {
          if (!isDisconnected && chrome.runtime?.id) {
            port.postMessage({ type: 'heartbeat' });
          } else {
            clearInterval(interval);
          }
        } catch (e) {
          clearInterval(interval);
        }
      }, 20000);

      port.onDisconnect.addListener(() => {
        isDisconnected = true;
        clearInterval(interval);
      });
      return port;
    } catch (e) {
      console.warn('[SPD] Keepalive port failed:', e.message);
      return null;
    }
  }

  Interface.updateState('loading', T.loading);
  const originalOverflow = document.body.style.overflow;
  // Abrimos el puerto keepalive antes de empezar el scan.
  // Esto mantiene el Service Worker de Chrome despierto durante todo el proceso.
  const keepalivePort = openSWKeepalive();

  try {
    const isAcademia = window.location.host.includes('academia.edu');
    const pageSelector = isAcademia 
      ? ".outer_page, .outer-page, [id^='outer_page_']" 
      : "div.outer_page_container div[id^='outer_page_']";
    const cleanupSelector = isAcademia 
      ? ".ad-slot, .js-access-gating-banner, .site-header, .document-footer, .related-papers, .modal-open, .js-fob-banner, .js-nav-container, .js-sidebar, header, nav, footer, .ds2-5-modal, .LoginModal, .SignupBar, #preact-border-shadow-host, .left-rail--container, .right-rail--container, .premium-upsell, [id$='Overlay'], .UIPopup, .fancybox-overlay, .outline--wrapper, .ds-signup-banner, .safe-sticky-ctas--container, .StickyContainer, .TopNav-cls1, .js-outline-wrapper, .work-card-container > aside, .page-navigation-floating-bar, .outline--toggle, .js-tc-loswp--outline-toggle, .js-outline-toggle, .outline, #outline, .outline--element, .sidebar, #sidebar, [id*='sidebar'], [class*='sidebar'], [id*='outline'], [class*='outline'], aside, div[class*='sticky'], div[class*='fixed'], div[class*='Floating'], .floating-badges, .js-floating-badges, .js-page-progress, .floating-badges__badge, .js-floating-outline-toggle, .ungated-pdf-viewer-panel__secondary-ctas-container, .ungated-variant__left-panel"
      : ".toolbar_drop, .global_header, .mobile_overlay, #scribd_c_wrapper, .promo_banner";

    const styleEl = document.createElement('style');
    styleEl.id = 'spd-clean-style';
    styleEl.innerHTML = `
        ${cleanupSelector} { 
            display: none !important; 
            visibility: hidden !important; 
            height: 0 !important; 
            width: 0 !important; 
            overflow: hidden !important; 
            opacity: 0 !important; 
            pointer-events: none !important; 
            position: absolute !important; 
            top: -9999px !important; 
            left: -9999px !important;
            z-index: -1 !important;
        } 
        ${isAcademia
          ? `.document_scroller, .js-scribd-document-container { overflow: visible !important; padding: 0 !important; margin: 0 !important; }`
          : `.document_scroller { overflow-y: auto !important; padding: 0 !important; margin: 0 !important; } .js-scribd-document-container { overflow: visible !important; padding: 0 !important; margin: 0 !important; }`
        }
        .outer_page, .outer_page_container, .outline--element { 
          margin: 0px auto !important; 
          padding: 0 !important; 
          border: none !important; 
          box-shadow: none !important; 
          position: relative !important; 
          overflow: visible !important; 
          visibility: visible !important;
          display: block !important;
          z-index: 10 !important;
        } 
        body { background: #525659 !important; ${isAcademia ? 'overflow: visible !important;' : ''} margin: 0 !important; padding: 0 !important; }
        
        /* Academia Virtual Embed isolation */
        ${isAcademia ? `
          .work-card, .js-work-container, .outline, .outer_page_container { 
            position: absolute !important; 
            top: 0 !important; 
            bottom: auto !important;
            left: 0 !important; 
            width: 100% !important; 
            z-index: 2147483640 !important; 
            background: #525659 !important;
            padding-top: 0px !important;
            display: block !important;
            visibility: visible !important;
          }
          .work-card-container { padding: 0 !important; margin: 0 !important; display: block !important; overflow: visible !important; }
        ` : ''}
    `;
    document.head.appendChild(styleEl);

    // Wake up Academia viewer if it's not fully initialized or no pages found
    const findPages = () => document.querySelectorAll(pageSelector);
    
    if (isAcademia) {
      if (findPages().length === 0) {
        const seeFullBtn = document.querySelector('.js-show-full-reader, button[data-test-id="see-full-pdf"], .work-show-full-pdf-button, .js-access-gating-banner button');
        if (seeFullBtn) {
          seeFullBtn.click();
          await new Promise(r => setTimeout(r, 2000));
        }

        window.scrollTo(0, window.scrollY + 800);
        await new Promise(r => setTimeout(r, 800));
        window.scrollTo(0, window.scrollY - 800);
        await new Promise(r => setTimeout(r, 1000));
      }
    }

    const pages = findPages();
    const total = pages.length;
    if (total === 0) throw new Error("No pages found.");

    // "Pre-scan warming": Quickly scroll through to wake up observers
    if (!isAcademia) {
        console.log('[SPD] Warming up lazy observers...');
        const scroller = document.querySelector('.document_scroller') || window;
        for (let j = 0; j < Math.min(total, 20); j += 5) {
            pages[j].scrollIntoView({ behavior: 'auto', block: 'center' });
            await new Promise(r => setTimeout(r, 100));
        }
        window.scrollTo(0, 0);
        await new Promise(r => setTimeout(r, 500));
    }

    const fname = Utils.getCleanFilename();
    console.log('[SPD] Starting HQ Scan for:', fname);

    // Dividimos en lotes para evitar "invalid string length" en documentos grandes.
    // El motor V8 tiene un límite ~512 MB para strings; acumular cientos de páginas
    // en PNG dentro de un único jsPDF lo supera. Guardamos un PDF por lote y
    // dejamos que el GC libere memoria entre lotes.
    const PAGES_PER_CHUNK = 50;
    const totalChunks = Math.ceil(total / PAGES_PER_CHUNK);
    const needsChunking = totalChunks > 1;

    // --- Native HQ Detection Helper ---
    const getNativeImage = async (page) => {
      // Hybrid pages render logos/lines in SVG/img and text in an HTML overlay.
      // Only extract a standalone image when the page has no overlaid HTML text.
      const hasTextOverlay = (page.innerText || '').trim().length > 15;
      if (hasTextOverlay) return null;

      const pageRect = page.getBoundingClientRect();
      // 1. Academia Specific Detection (SVG/Image objects)
      if (isAcademia) {
          // If already inlined as SVG data URL by inlineObjectSvgs, rasterize at high resolution
          const inlinedImg = page.querySelector('img[src^="data:image/svg+xml"]');
          if (inlinedImg && inlinedImg.src) {
              const rasterized = await PDFHandler.rasterizeImageDataUrl(inlinedImg.src, pageRect.width, pageRect.height);
              if (rasterized) return rasterized;
          }
          // Check for single full-page image inside Academia page
          const pageImgs = Array.from(page.querySelectorAll('img'))
            .filter(img => img.getBoundingClientRect().width > 100 && img.getBoundingClientRect().height > 100);
          if (pageImgs.length === 1 && pageImgs[0].src) {
              if (pageImgs[0].src.startsWith('data:image/')) {
                  return await PDFHandler.rasterizeImageDataUrl(pageImgs[0].src, pageRect.width, pageRect.height);
              }
              if (pageImgs[0].src.startsWith('http')) {
                  const res = await Utils.sendMessageAsync({ action: 'fetch_image', url: pageImgs[0].src });
                  if (res.success && res.data) {
                      return await PDFHandler.rasterizeImageDataUrl(res.data, pageRect.width, pageRect.height);
                  }
              }
          }
          return null;
      }
      
      // 2. Scribd Specific Detection
      const imgEls = Array.from(page.querySelectorAll('img.absimg, img[src*="html.scribdassets"], img.orig_image'))
        .filter(img => img.getBoundingClientRect().width > 50 && img.getBoundingClientRect().height > 50);

      if (imgEls.length === 1) {
        const imgEl = imgEls[0];
        if (imgEl.src && imgEl.src.startsWith('data:image/')) {
          return imgEl.src;
        }
        if (imgEl.src && imgEl.src.startsWith('http')) {
          const res = await Utils.sendMessageAsync({ action: 'fetch_image', url: imgEl.src });
          if (res.success && res.data) return res.data;
        }
      }
      return null;
    };

    const hasPageContent = (page) => {
      if (!page) return false;
      if (page.innerText && page.innerText.trim().length > 0) return true;
      if (page.querySelector('img, canvas, svg, object[data*=".svg"], .image_layer, .text_layer, .newpage, .absimg')) return true;
      return false;
    };

    const waitForPageHydration = async (page) => {
      const scroller = !isAcademia ? document.querySelector('.document_scroller') : null;
      const maxAttempts = isAcademia ? 12 : 24; // up to ~6s for Scribd lazy-loaded pages
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (hasPageContent(page)) return true;

        page.scrollIntoView({ behavior: 'instant', block: 'center' });
        if (scroller && scroller.scrollHeight > scroller.clientHeight) {
          const delta = (attempt % 2 === 0) ? 15 : -15;
          scroller.scrollTop += delta;
          scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
        } else {
          window.scrollBy(0, (attempt % 2 === 0) ? 10 : -10);
          window.dispatchEvent(new Event('scroll'));
        }
        await new Promise(r => setTimeout(r, 250));
      }
      return hasPageContent(page);
    };

    for (let chunk = 0; chunk < totalChunks; chunk++) {
      const chunkStart = chunk * PAGES_PER_CHUNK;
      const chunkEnd = Math.min(chunkStart + PAGES_PER_CHUNK, total);
      const chunkLabel = needsChunking ? ` (parte ${chunk + 1}/${totalChunks})` : '';

      // Nuevo documento por lote → se libera al llamar pdf.save()
      const pdf = PDFHandler.init();

      for (let i = chunkStart; i < chunkEnd; i++) {
        const page = pages[i];

        resetZoom();
        page.scrollIntoView({ behavior: 'instant', block: 'center' });
        await ensureVisible(fname);

        // Trigger lazy-loading for Scribd embeds and wait until page DOM actually hydrates
        if (!isAcademia) {
            const scroller = document.querySelector('.document_scroller');
            if (scroller && scroller.scrollHeight > scroller.clientHeight) {
                scroller.scrollTop += 10;
                scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
                await new Promise(r => setTimeout(r, 80));
                scroller.scrollTop -= 10;
                scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
            } else {
                window.scrollBy(0, 5);
                window.dispatchEvent(new Event('scroll'));
                await new Promise(r => setTimeout(r, 80));
                window.scrollBy(0, -5);
                window.dispatchEvent(new Event('scroll'));
            }
        }

        await waitForPageHydration(page);

        // 2. Hydrate lazy images, inline SVG objects, preload cross-origin images, then wait for decode
        Utils.hydrateLazyImages(page);
        await Utils.inlineObjectSvgs(page);
        await Utils.preloadExternalImages(page);
        await Utils.waitForImages(page);
        
        // Final settle time 
        await new Promise(r => setTimeout(r, isAcademia ? 600 : 500));

        // Get dimensions for scaling
        const rect = page.getBoundingClientRect();

        // 3. Capture Strategy
        let captureSuccess = false;
        let captureData = null;

        // Try Native HQ first for 'native' and 'quality' (Smart Scan) on pure-image pages
        if (mode === 'native' || mode === 'quality') {
            const nativeData = await getNativeImage(page);
            if (nativeData) {
                captureData = nativeData;
                captureSuccess = true;
            } else if (mode === 'native') {
                console.log('[SPD] Native HQ fallback for page', i + 1);
            }
        }

        // Use real Tiled Browser Capture for 'fit' AND for hybrid Scribd pages
        // (html2canvas breaks Scribd's CSS clip:rect() image sprites & scaled fonts)
        if (!captureSuccess && (mode === 'fit' || !isAcademia)) {
            try {
              captureData = await captureElementTiled(page, fname);
              captureSuccess = true;
            } catch (err) {
              console.log('[SPD] Tiled capture fallback on page', i + 1, err);
            }
        }

        if (!captureSuccess) {
            // HTML2Canvas capture (primary for hybrid Academia pages, fallback for Scribd)
            try {
              captureData = await captureElementWithHtml2Canvas(page);
              captureSuccess = true;
            } catch (err) {
               console.log('[SPD] html2canvas fallback on page', i + 1);
              
              const overlay = document.getElementById('sdl-overlay');
              if (overlay) overlay.style.display = 'none';
              
              const res = await Utils.sendMessageAsync({ action: 'capture_tab' });
              
              if (overlay) overlay.style.display = 'flex';
              
              if (res.success && res.image) {
                captureData = res.image;
                captureSuccess = true;
              }
            }
        }

        if (captureSuccess && captureData) {
          // Si usamos html2canvas, el dataURL ya es el elemento exacto
          await PDFHandler.addPageFromCanvas(pdf, captureData, rect);
        } else {
          console.warn('[SPD] Capture failed on page', i + 1);
        }

        const pct = Math.round(((i + 1) / total) * 100);
        Interface.updateProgress(pct, `${i + 1}/${total}${chunkLabel}`);
      }

      // Guardar el lote y dar tiempo al GC antes de iniciar el siguiente
      Interface.updateState('saving', T.saving + chunkLabel);
      const partSuffix = needsChunking ? `_parte_${chunk + 1}_de_${totalChunks}` : '';
      
      try {
        const b64 = pdf.output('datauristring');
        await Utils.sendMessageAsync({ 
          action: 'download_pdf', 
          url: b64, 
          filename: `${fname}${partSuffix}.pdf` 
        });
      } catch (err) {
        console.warn('[SPD] Background download failed, trying local save...', err);
        pdf.save(`${fname}${partSuffix}.pdf`);
      }
      
      await new Promise(r => setTimeout(r, 800));
    }

    Interface.updateState('success', T.success);

    // Cleanup: cerramos el keepalive y restauramos el estado de la página
    if (activeBtnEl) activeBtnEl.classList.remove('sdl-scanning');
    keepalivePort?.disconnect();
    resetZoom();
    document.body.style.overflow = originalOverflow || '';
    document.getElementById('spd-clean-style')?.remove();
    const finishedBtnId = AppState.activeBtnId;
    setTimeout(() => {
      AppState.isProcessing = false;
      Interface.resetButton(finishedBtnId);
    }, 3000);

  } catch (e) {
    console.error(e);
    if (activeBtnEl) activeBtnEl.classList.remove('sdl-scanning');
    keepalivePort?.disconnect();
    resetZoom();
    document.body.style.overflow = originalOverflow || '';
    document.getElementById('spd-clean-style')?.remove();
    Interface.updateState('error', T.error + e.message);
    AppState.isProcessing = false;
    if (document.getElementById('sdl-overlay')) document.getElementById('sdl-overlay').style.display = 'flex';
  }
}

async function activateDownloadMode() {
  const docId = Utils.getDocumentId();
  if (docId) {
    // Re-capture and persist fresh document title right before navigating to /embeds/
    const freshTitle = Utils.getCleanFilename();
    if (freshTitle && freshTitle !== 'documento') {
      Utils.saveDocName(docId, freshTitle, window.location.href);
    }
    Interface.updateState('loading', 'Yönlendiriliyor...');
    // Redirect to the embeds view which is cleaner and fully supported by our HQ engine
    window.location.href = `https://www.scribd.com/embeds/${docId}/content?start_page=1&view_mode=scroll&access_key=key-dummy`;
  } else {
    Interface.updateState('error', 'Doküman ID bulunamadı');
  }
}

async function executeAcademiaDownload() {
  if (AppState.isProcessing) return;
  AppState.isProcessing = true;

  const I18nSafe = window.I18n;
  const lang = AppState.language || 'tr';
  const T = (I18nSafe[lang] && I18nSafe[lang].overlay) ? I18nSafe[lang].overlay : I18nSafe.tr.overlay;

  try {
    Interface.updateState('loading', T.states.loading);
    const url = window.location.href;

    // Step 1: Parse & request PDF format
    Interface.updateState('fetching', T.states.fetching);
    const paperData = await window.AcademiaLogic.parsePaper(url);
    const docId = paperData.documentId;
    const detectedName = Utils.getCleanFilename();
    const title = (detectedName && detectedName !== 'documento')
      ? detectedName
      : (paperData.title ? sanitizeFilename(paperData.title) : 'Academia_Document');
    await window.AcademiaLogic.updateFormat(docId, 'pdf');

    // Step 2: Poll
    Interface.updateState('polling', T.states.polling);
    const downloadUrl = await window.AcademiaLogic.pollForDownloadUrl(docId);

    // Step 3: Trigger download via background (force_download)
    Interface.updateState('saving', T.states.saving);
    const downloadRes = await window.AcademiaLogic.triggerDownload(downloadUrl, title);

    if (downloadRes && downloadRes.success) {
      Interface.updateState('success', T.states.success);
    } else {
      throw new Error(downloadRes?.error || 'Download failed');
    }

    const finishedBtnId = AppState.activeBtnId;
    setTimeout(() => {
      AppState.isProcessing = false;
      Interface.resetButton(finishedBtnId);
    }, 3000);

  } catch (e) {
    console.error('[Academia] Error:', e);
    Interface.updateState('error', T.errors.academia_failed + ' ' + e.message);
    AppState.isProcessing = false;
  }
}


async function executeScribdDownload() {
  if (AppState.isProcessing) return;
  AppState.isProcessing = true;

  const freshName = Utils.getCleanFilename();
  const docId = Utils.getDocumentId();
  let targetUrl = AppState.cachedUrl;
  
  if (!targetUrl) {
    const slug = freshName.replace(/\s+/g, '-').toLowerCase();
    targetUrl = `https://www.scribd.com/document/${docId}/${slug}`;
  }

  const I18nSafe = window.I18n || {};
  const toastT = I18nSafe[AppState.language]?.toast || I18nSafe.tr?.toast || {};
  Interface.updateState('loading', toastT.init?.desc || 'Bağlanılıyor...');
  
  const res = await Utils.sendMessageAsync({ 
    action: "open_external_downloader", 
    docUrl: targetUrl, 
    docName: freshName 
  });

  if (!res || !res.success) {
    AppState.isProcessing = false;
    Interface.updateState('error', res?.error || 'Bağlantı başarısız');
  }
}

function sanitizeFilename(name) { 
  // Normalize Unicode (NFC merges decomposed Turkish/diacritic chars) and remove forbidden FS chars
  return String(name || '')
    .normalize('NFC')
    .replace(/[\\/?%*:|"<>\x00-\x1f]/g, '')
    .replace(/\s+/g, ' ')
    .trim(); 
}

// --- UI Interface ---

const Interface = {
  _listenerController: null,
  _storageListenerRegistered: false,

  cleanupListeners: () => {
    if (Interface._listenerController) {
      Interface._listenerController.abort();
      Interface._listenerController = null;
    }
  },

  removeOverlay: () => {
    Interface.cleanupListeners();
    document.getElementById('sdl-overlay')?.remove();
  },

  toggleFocusTabBtn: (show) => {
    const focusBtn = document.getElementById('sdl-focus-tab-btn');
    if (focusBtn) focusBtn.hidden = !show;
  },

  render: async () => {
    const existing = document.getElementById('sdl-overlay');
    const currentName = AppState.cachedName || "";

    if (existing) {
      if (currentName && currentName !== "documento") return;
    }
    
    const docId = Utils.getDocumentId();
    if (!docId) return;
    const isEmbed = Utils.isEmbedView();

    // Cargar preferencia de idioma con manejo de contexto invalidado.
    // 'Extension context invalidated' ocurre si la extensión se recargó
    // sin recargar la pestaña del documento.
    try {
      chrome.storage.local.get(['language'], (res) => {
        if (chrome.runtime.lastError) {
          // Contexto inválido: usar idioma por defecto y continuar
          AppState.language = 'tr';
        } else {
          AppState.language = (res && res.language) || 'tr';
        }
        Interface.draw(docId, isEmbed);
      });
    } catch (e) {
      // Contexto de extensión ya no es válido: renderizar con fallback
      AppState.language = 'tr';
      Interface.draw(docId, isEmbed);
    }
  },

  draw: async (docId, isEmbed) => {
    const isAcademia = window.location.host.includes('academia.edu');
    let storedData = { name: null, fullUrl: null };
    try { storedData = await Utils.loadDocData(docId); } catch (e) { }

    if (!isEmbed && !isAcademia) {
      const rawName = Utils.getCleanFilename();
      const rawUrl = window.location.href;
      if (rawName && rawName !== "documento") {
        console.log('[SPD] Detected and saving fresh name:', rawName);
        Utils.saveDocName(docId, rawName, rawUrl);
        AppState.cachedName = rawName;
        AppState.cachedUrl = rawUrl;
      }
    } else {
      // On embed pages, try to get from storage, but if that's generic, try current metadata
      if (storedData.name && storedData.name !== "documento") {
        AppState.cachedName = storedData.name;
      } else {
        const freshEmbedName = Utils.getCleanFilename();
        if (freshEmbedName && freshEmbedName !== "documento") {
          AppState.cachedName = freshEmbedName;
        }
      }
      if (storedData.fullUrl) AppState.cachedUrl = storedData.fullUrl;
    }

    const docName = AppState.cachedName || Utils.getCleanFilename();

    // I18N TEXTS
    // I18N TEXTS - Failsafe in case I18n lib isn't loaded (e.g. extension not reloaded)
    // Fallback usado solo si la librería i18n.js no cargó correctamente.
    // Debe mantenerse sincronizado con libs/i18n.js.
    const FallbackI18n = {
      tr: {
        overlay: {
          title: "⚡ Scribd Downloader", id: "Doküman ID:", file: "Dosya:", pages: "Sayfa:", analyzing: "Sayfalar sayılıyor...",
          activate: "▶ İNDİRME MODUNU AKTİF ET",
          hq_btn: "AKILLI TARAMA (HQ)", hq_badge: "GÜVENLİ",
          hq_tooltip: "Her sayfayı tek tek yüksek çözünürlüklü PNG görseli olarak yakalar ve bir PDF dosyasında birleştirir.",
          adv_opts: "GELİŞMİŞ SEÇENEKLER",
          vec_btn: "ORİJİNAL PDF", vec_badge: "API",
          vec_tooltip: "Orijinal PDF dosyasını harici sunuculardan indirmeye çalışır. Hata verirse diğer kaydetme yöntemlerinden birini kullanın.",
          large_doc_warning: "⚠️ Büyük doküman tespit edildi ({pages} sayfa). Akıllı Tarama çok uzun sürebilir ve birden fazla dosya oluşturabilir. %100 tavsiye edilen: \"Orijinal PDF\" kullanın.",
          title_academia: "⚡ Academia Downloader",
          download_pdf: "ORİJİNAL PDF",
          states: { loading: "Tarama hazırlanıyor...", saving: "PDF Oluşturuluyor...", success: "PDF Kaydedildi!", error: "Hata: " }
        }
      }
    };
    const I18nSafe = window.I18n || FallbackI18n;
    const lang = AppState.language || 'tr';
    const T = (I18nSafe[lang] && I18nSafe[lang].overlay) ? I18nSafe[lang].overlay : (I18nSafe.tr?.overlay || FallbackI18n.tr.overlay);

    const overlay = document.createElement('div');
    overlay.id = 'sdl-overlay';
    if (lang === 'ar') {
      overlay.dir = 'rtl';
      overlay.classList.add('sdl-rtl');
    } else {
      overlay.dir = 'ltr';
    }

    const headerTitle = isAcademia ? (T.title_academia || "Academia Downloader") : T.title;

    let contentHtml = `
            <div class="sdl-card sdl-glass">
                <div class="sdl-header">
                    <span class="sdl-brand">${headerTitle}</span>
                    <div class="sdl-controls">
                        <button class="sdl-minimize" type="button" title="Minimize">−</button>
                    </div>
                </div>
                <div class="sdl-info-grid">
                    <div class="sdl-row"><span class="sdl-label">${T.id}</span><span class="sdl-value" id="sdl-doc-id"></span></div>
                    <div class="sdl-row"><span class="sdl-label">${T.file}</span><span class="sdl-value sdl-truncate" id="sdl-doc-name"></span></div>
                    <div id="sdl-progress-status" class="sdl-progress-status"></div>
                    <button id="sdl-focus-tab-btn" class="sdl-focus-tab-btn" type="button" hidden>${T.show_tab || 'Doğrulama Sekmesini Göster'}</button>
        `;

    // Declaradas antes del if/else: el handler de mainBtn.onclick las usa
    // desde fuera del bloque, por eso necesitan scope de función, no de bloque.
    const LARGE_DOC_THRESHOLD = 100;
    let isLargeDoc = false;

    if (isAcademia) {
      const pageCount = Utils.countPages();
      isLargeDoc = pageCount >= LARGE_DOC_THRESHOLD;
      const warningText = isLargeDoc ? (T.large_doc_warning || '⚠️ Büyük doküman ({pages} sayfa).').replace('{pages}', pageCount) : '';

      contentHtml += `
                <div class="sdl-row"><span class="sdl-label">${T.pages}</span><span class="sdl-value">${pageCount > 0 ? pageCount : T.analyzing}</span></div>
                </div>
                <div class="sdl-progress-track"><div id="sdl-progress-fill"></div></div>
                
                ${isLargeDoc ? `<div class="sdl-large-doc-warning"><p class="sdl-warning-text">${warningText}</p></div>` : ''}

                <div class="sdl-actions">
                    <p class="sdl-scroll-notice">${T.scroll_notice}</p>
                    <div class="sdl-btn-container">
                        <button id="sdl-action-btn" class="sdl-btn sdl-btn-primary">
                            <span>${T.hq_btn}</span>
                            <span class="sdl-badge safe">${T.hq_badge}</span>
                        </button>
                        <span class="sdl-tooltip">${T.hq_tooltip}</span>
                    </div>
                    
                    <div class="sdl-divider">${T.adv_opts}</div>

                    <div class="sdl-btn-container">
                        <button id="sdl-hq-native-btn" class="sdl-btn sdl-btn-native sdl-btn-twoline">
                            <div class="sdl-btn-body">
                                <span class="sdl-btn-title">${T.hq_native_btn}</span>
                                <span class="sdl-btn-sub">${T.hq_native_sub || "Original Resolution"}</span>
                            </div>
                            <span class="sdl-badge safe">${T.hq_native_badge}</span>
                        </button>
                        <span class="sdl-tooltip">${T.hq_native_tooltip}</span>
                    </div>

                    <div class="sdl-btn-container">
                        <button id="sdl-hq-fit-btn" class="sdl-btn sdl-btn-fit sdl-btn-twoline">
                            <div class="sdl-btn-body">
                                <span class="sdl-btn-title">${T.hq_fit_btn}</span>
                                <span class="sdl-btn-sub">${T.hq_fit_sub || "Compatible scrolling"}</span>
                            </div>
                            <span class="sdl-badge safe">${T.hq_fit_badge}</span>
                        </button>
                        <span class="sdl-tooltip">${T.hq_fit_tooltip}</span>
                    </div>

                    <div class="sdl-btn-container">
                        <button id="sdl-bridge-btn" class="sdl-btn sdl-btn-bridge">
                            <span>${T.download_pdf || "DOWNLOAD PDF"}</span>
                            <span class="sdl-badge safe">${T.vec_badge || "API"}</span>
                        </button>
                        <span class="sdl-tooltip">${T.vec_tooltip}</span>
                    </div>
                </div>
            </div>
            `;
    } else if (!isEmbed) {
      contentHtml += `
                </div>
                <div class="sdl-actions">
                    <div class="sdl-btn-container">
                        <button id="sdl-action-btn" class="sdl-btn sdl-btn-glow">
                            <span>${T.activate}</span>
                            <span class="sdl-badge">GO</span>
                        </button>
                    </div>
                </div>
            </div>
            `;
    } else {
      const pageCount = Utils.countPages();

      // Umbral a partir del cual advertimos al usuario: documentos grandes
      // tardan horas en el modo HQ y generan múltiples archivos.
      isLargeDoc = pageCount >= LARGE_DOC_THRESHOLD;

      // Construir el mensaje interpolando el número real de páginas
      const warningText = isLargeDoc
        ? (T.large_doc_warning || '⚠️ Large document detected.').replace('{pages}', pageCount)
        : '';

      contentHtml += `
                    <div class="sdl-row"><span class="sdl-label">${T.pages}</span><span class="sdl-value">${pageCount > 0 ? pageCount : T.analyzing}</span></div>
                </div>
                <div class="sdl-progress-track"><div id="sdl-progress-fill"></div></div>

                ${isLargeDoc ? `
                <div class="sdl-large-doc-warning">
                  <p class="sdl-warning-text">${warningText}</p>
                  <button id="sdl-warning-pdf-btn" class="sdl-btn sdl-btn-bridge sdl-btn-warning-cta">
                    <span>${T.vec_btn}</span>
                    <span class="sdl-badge beta">${T.vec_badge}</span>
                  </button>
                </div>` : ''}

                  <div class="sdl-actions">
                    <p class="sdl-scroll-notice">${T.scroll_notice}</p>
                    <div class="sdl-btn-container">
                        <button id="sdl-action-btn" class="sdl-btn sdl-btn-primary">
                            <span>${T.hq_btn}</span>
                            <span class="sdl-badge safe">${T.hq_badge}</span>
                        </button>
                        <span class="sdl-tooltip">${T.hq_tooltip}</span>
                        ${isLargeDoc ? `<p id="sdl-hq-toast" class="sdl-hq-toast" hidden></p>` : ''}
                    </div>

                    <div class="sdl-divider">${T.adv_opts}</div>

                    <div class="sdl-btn-container">
                        <button id="sdl-hq-native-btn" class="sdl-btn sdl-btn-native sdl-btn-twoline">
                            <div class="sdl-btn-body">
                                <span class="sdl-btn-title">${T.hq_native_btn}</span>
                                <span class="sdl-btn-sub">${T.hq_native_sub}</span>
                            </div>
                            <span class="sdl-badge safe">${T.hq_native_badge}</span>
                        </button>
                        <span class="sdl-tooltip">${T.hq_native_tooltip}</span>
                    </div>

                    <div class="sdl-btn-container">
                        <button id="sdl-hq-fit-btn" class="sdl-btn sdl-btn-fit sdl-btn-twoline">
                            <div class="sdl-btn-body">
                                <span class="sdl-btn-title">${T.hq_fit_btn}</span>
                                <span class="sdl-btn-sub">${T.hq_fit_sub}</span>
                            </div>
                            <span class="sdl-badge safe">${T.hq_fit_badge}</span>
                        </button>
                        <span class="sdl-tooltip">${T.hq_fit_tooltip}</span>
                    </div>

                    <div class="sdl-btn-container">
                        <button id="sdl-bridge-btn" class="sdl-btn sdl-btn-bridge">
                            <span>${T.vec_btn}</span>
                            <span class="sdl-badge beta">${T.vec_badge}</span>
                        </button>
                        <span class="sdl-tooltip">${T.vec_tooltip}</span>
                    </div>
                </div>
            </div>
            `;
    }

    const existingOverlay = document.getElementById('sdl-overlay');
    if (existingOverlay) {
      // Just update the UI instead of re-creating if it already exists
      const valueEl = existingOverlay.querySelector('.sdl-value.sdl-truncate');
      if (valueEl) {
        valueEl.innerText = docName;
        valueEl.title = docName;
      }
      return;
    }

    overlay.innerHTML = contentHtml;

    // Safely assign untrusted page metadata via textContent / properties (prevents HTML injection)
    const docIdEl = overlay.querySelector('#sdl-doc-id');
    if (docIdEl) docIdEl.textContent = docId;
    const docNameEl = overlay.querySelector('#sdl-doc-name');
    if (docNameEl) {
      docNameEl.textContent = docName;
      docNameEl.title = docName;
    }

    document.body.appendChild(overlay);

    const nativeBtn = document.getElementById('sdl-hq-native-btn');
    const fitBtn = document.getElementById('sdl-hq-fit-btn');
    const bridgeBtn = document.getElementById('sdl-bridge-btn');
    const mainBtn = document.getElementById('sdl-action-btn');
    const focusTabBtn = document.getElementById('sdl-focus-tab-btn');
    const card = overlay.querySelector('.sdl-card');
    const dragHeader = overlay.querySelector('.sdl-header');

    if (focusTabBtn) {
      focusTabBtn.onclick = () => {
        Utils.sendMessageAsync({ action: "focus_autopilot_tab" });
      };
    }

    // Abort previous global listeners if any before binding fresh ones
    Interface.cleanupListeners();
    Interface._listenerController = new AbortController();
    const listenerSignal = Interface._listenerController.signal;

    // --- Drag and Drop Logic ---
    let isDragging = false;
    let didDrag = false; // Flag to distinguish between drag and click
    let offset = { x: 0, y: 0 };
    let startPos = { x: 0, y: 0 };

    dragHeader.onmousedown = (e) => {
        // Prevent drag when clicking on control buttons
        if (e.target.closest('.sdl-controls')) return;
        
        isDragging = true;
        didDrag = false;
        startPos.x = e.clientX;
        startPos.y = e.clientY;

        const rect = card.getBoundingClientRect();
        offset.x = e.clientX - rect.left;
        offset.y = e.clientY - rect.top;
        
        overlay.classList.add('sdl-no-transition');
        card.style.transition = 'none';
        dragHeader.style.cursor = 'grabbing';
        document.body.style.userSelect = 'none';
    };

    window.addEventListener('mousemove', (e) => {
        if (!isDragging) return;
        
        // Mark as drag if moved more than 3 pixels
        if (Math.abs(e.clientX - startPos.x) > 3 || Math.abs(e.clientY - startPos.y) > 3) {
            didDrag = true;
        }

        const x = e.clientX - offset.x;
        const y = e.clientY - offset.y;
        
        // Strict Boundaries (ensure entire card stays in viewport)
        const safeX = Math.max(0, Math.min(x, window.innerWidth - card.offsetWidth));
        const safeY = Math.max(0, Math.min(y, window.innerHeight - card.offsetHeight));
        
        overlay.style.top = safeY + 'px';
        overlay.style.left = safeX + 'px';
        overlay.style.right = 'auto';
        overlay.style.bottom = 'auto';
    }, { signal: listenerSignal });

    window.addEventListener('mouseup', () => {
        if (!isDragging) return;
        isDragging = false;
        overlay.classList.remove('sdl-no-transition');
        card.style.transition = '';
        dragHeader.style.cursor = 'pointer';
        document.body.style.userSelect = 'auto';
        
        // Store position
        chrome.storage.local.set({ 
            'sdl_pos': { top: overlay.style.top, left: overlay.style.left } 
        });
    }, { signal: listenerSignal });

    // Handle Window Resize to keep popup visible
    window.addEventListener('resize', () => {
        const rect = card.getBoundingClientRect();
        let top = rect.top;
        let left = rect.left;
        
        const maxTop = window.innerHeight - card.offsetHeight;
        const maxLeft = window.innerWidth - card.offsetWidth;
        
        if (top > maxTop || left > maxLeft) {
            top = Math.max(0, Math.min(top, maxTop));
            left = Math.max(0, Math.min(left, maxLeft));
            
            overlay.style.top = top + 'px';
            overlay.style.left = left + 'px';
            
            chrome.storage.local.set({ 'sdl_pos': { top: overlay.style.top, left: overlay.style.left } });
        }
    }, { signal: listenerSignal });

      // Check for saved position (or set default bottom-right position)
      chrome.storage.local.get(['sdl_pos'], (res) => {
          if (res.sdl_pos) {
              overlay.style.top = res.sdl_pos.top;
              overlay.style.left = res.sdl_pos.left;
          } else {
              // DEFAULT POSITION: BOTTOM RIGHT (Safe area)
              const viewportH = window.innerHeight;
              const viewportW = window.innerWidth;
              // Ensure we use card height/width for pixel-perfect placement
              const initialH = card.offsetHeight || 240; // Fallback to 240 if not yet rendered
              const initialW = card.offsetWidth || 340;  // Fallback to 340 if not yet rendered
              
              overlay.style.top = (viewportH - initialH - 40) + 'px';
              overlay.style.left = (viewportW - initialW - 40) + 'px';
          }
  
          overlay.style.right = 'auto';
          overlay.style.bottom = 'auto';
        
        // Final boundary check guard
        setTimeout(() => {
            const rect = card.getBoundingClientRect();
            const maxTop = Math.max(10, window.innerHeight - card.offsetHeight - 10);
            const maxLeft = Math.max(10, window.innerWidth - card.offsetWidth - 10);
            if (rect.top > maxTop || rect.left > maxLeft || rect.top < 10 || rect.left < 10) {
               overlay.style.top = Math.max(10, Math.min(rect.top, maxTop)) + 'px';
               overlay.style.left = Math.max(10, Math.min(rect.left, maxLeft)) + 'px';
            }
        }, 300);
    });

    if (nativeBtn) nativeBtn.onclick = () => { AppState.activeBtnId = 'sdl-hq-native-btn'; executeHQScan('native'); };
    if (fitBtn) fitBtn.onclick = () => { AppState.activeBtnId = 'sdl-hq-fit-btn'; executeHQScan('fit'); };

    if (mainBtn) {
      mainBtn.onclick = () => {
        AppState.activeBtnId = 'sdl-action-btn';
        if (!isEmbed && !isAcademia) {
          activateDownloadMode();
        } else {
          if (isLargeDoc) {
            const hqToast = document.getElementById('sdl-hq-toast');
            if (hqToast && T.hq_long_warning) {
              hqToast.textContent = T.hq_long_warning;
              hqToast.hidden = false;
            }
          }
          executeHQScan();
        }
      };
    }

    if (bridgeBtn) {
      bridgeBtn.onclick = () => {
        AppState.activeBtnId = 'sdl-bridge-btn';
        if (isAcademia) {
          executeAcademiaDownload();
        } else {
          executeScribdDownload();
        }
      };
    }

    // El botón del banner de advertencia dispara la misma lógica de descarga
    // pero siempre existe (solo para documentos grandes).
    const warningPdfBtn = document.getElementById('sdl-warning-pdf-btn');
    if (warningPdfBtn) {
      warningPdfBtn.onclick = () => {
        AppState.activeBtnId = 'sdl-warning-pdf-btn';
        if (isAcademia) {
          executeAcademiaDownload();
        } else {
          executeScribdDownload();
        }
      };
    }

    const header = overlay.querySelector('.sdl-header');
    if (header) {
      header.onclick = (e) => {
        // IMPORTANT: If we just finished dragging, ignore the click
        if (didDrag) {
          didDrag = false;
          return;
        }

        const card = overlay.querySelector('.sdl-card');
        const minBtn = header.querySelector('.sdl-minimize');
        if (card) {
          // --- ANCHOR CONVERSION FIX ---
          // Convert bottom/right CSS lock to explicit top/left before any transition.
          // This prevents the 'bottom' anchor from clashing with the 'top' animation during maximize.
          if (!overlay.style.top) {
            const overlayRect = overlay.getBoundingClientRect();
            overlay.style.top = overlayRect.top + 'px';
            overlay.style.left = overlayRect.left + 'px';
            overlay.style.bottom = 'auto';
            overlay.style.right = 'auto';
            chrome.storage.local.set({ 'sdl_pos': { top: overlay.style.top, left: overlay.style.left } });
          }

          const isExpanding = card.classList.contains('sdl-minimized');
          
          if (!isExpanding) {
            // "KÜÇÜLMEDEN" HEMEN ÖNCE: Mevcut büyük hali hafızaya (memory) al
            overlay.dataset.memTop = overlay.style.top || overlay.getBoundingClientRect().top + 'px';
            overlay.dataset.memLeft = overlay.style.left || overlay.getBoundingClientRect().left + 'px';
            overlay.dataset.memHeight = card.offsetHeight + 'px';
            overlay.dataset.memWidth = card.offsetWidth + 'px';
          }

          card.classList.toggle('sdl-minimized');
          
          if (minBtn) {
            minBtn.innerText = card.classList.contains('sdl-minimized') ? '+' : '−';
            minBtn.title = card.classList.contains('sdl-minimized') ? 'Expand' : 'Minimize';
          }

          // Buffer time for DOM updates to reflect targets
          // Small delay (10ms) to ensure the class change is processed, 
          // then start the position transition immediately to match size transition
          // Buffer time for DOM updates
          setTimeout(() => {
            const viewportH = window.innerHeight;
            const viewportW = window.innerWidth;
            
            card.classList.remove('sdl-no-transition');

            if (isExpanding) {
              // BÜYÜTÜLÜRKEN: Doğal yüksekliği koru (sabit height kilidi scrollbar oluşturmasın)
              card.style.height = '';
              card.style.width = '';

              const memTop = overlay.dataset.memTop;
              const memLeft = overlay.dataset.memLeft;
              const naturalHeight = card.offsetHeight || parseInt(overlay.dataset.memHeight) || 520;
              const naturalWidth = card.offsetWidth || 340;

              const tTop = parseInt(memTop);
              const tLeft = parseInt(memLeft);
              const maxTop = Math.max(10, viewportH - naturalHeight - 10);
              const maxLeft = Math.max(10, viewportW - naturalWidth - 10);

              const safeTop = Math.max(10, Math.min(isNaN(tTop) ? maxTop : tTop, maxTop));
              const safeLeft = Math.max(10, Math.min(isNaN(tLeft) ? maxLeft : tLeft, maxLeft));

              overlay.style.top = safeTop + 'px';
              overlay.style.left = safeLeft + 'px';
            } else {
              // KÜÇÜLTÜLÜRKEN: Sabit inline boyutları temizle, CSS .sdl-minimized yönetsin
              card.style.height = '';
              card.style.width = '';
              const targetHeight = card.offsetHeight;
              const targetWidth = 240;
              
              // --- MINIMIZE SNAPPING (Köşelere Yapışma) ---
              const rect = overlay.getBoundingClientRect();
              const centerX = rect.left + rect.width / 2;
              const newTop = Math.max(10, viewportH - targetHeight - 20);
              let newLeft = 20; // Default: Bottom Left
              
              if (centerX > viewportW / 2) {
                // If it is mostly on the right side, snap to Bottom Right
                newLeft = Math.max(10, viewportW - targetWidth - 20);
              }
              
              overlay.style.top = newTop + 'px';
              overlay.style.left = newLeft + 'px';
            }
            
            // Persist the new position
            chrome.storage.local.set({ 
              'sdl_pos': { top: overlay.style.top, left: overlay.style.left } 
            });
          }, 10); 
        }
      };
    }

    // Register storage listener once to avoid stacking on re-renders
    if (!Interface._storageListenerRegistered) {
      Interface._storageListenerRegistered = true;
      chrome.storage.onChanged.addListener((changes) => {
        if (changes.language) {
          Interface.removeOverlay();
          Interface.render();
        }
      });
    }
  },

  _getButtonLabelEl: (btn) => {
    if (!btn) return null;
    return btn.querySelector('.sdl-btn-title') || btn.querySelector('span:first-child');
  },

  resetButton: (btnId) => {
    const btn = document.getElementById(btnId || AppState.activeBtnId) || document.getElementById('sdl-action-btn');
    if (btn) {
      const labelEl = Interface._getButtonLabelEl(btn);
      if (labelEl && btn.dataset.origLabel) {
        labelEl.innerText = btn.dataset.origLabel;
      }
      btn.disabled = false;
      btn.style.cursor = 'pointer';
      btn.style.removeProperty('background');
      btn.classList.remove('sdl-pulse-success', 'sdl-scanning');
    }
    const statusEl = document.getElementById('sdl-progress-status');
    if (statusEl) {
      statusEl.innerText = '';
      statusEl.style.color = '';
    }
    const fill = document.getElementById('sdl-progress-fill');
    if (fill) fill.style.width = '0%';
    Interface.toggleFocusTabBtn(false);
  },

  updateState: (state, text) => {
    const activeBtn = document.getElementById(AppState.activeBtnId) || document.getElementById('sdl-action-btn');
    const statusEl = document.getElementById('sdl-progress-status');
    
    if (statusEl) statusEl.innerText = text;

    if (activeBtn) {
      const labelEl = Interface._getButtonLabelEl(activeBtn);
      if (labelEl) {
        if (!activeBtn.dataset.origLabel) {
          activeBtn.dataset.origLabel = labelEl.innerText;
        }
        labelEl.innerText = text;
      }
      if (state === 'loading') {
        activeBtn.disabled = true;
        activeBtn.style.cursor = 'wait';
        activeBtn.style.removeProperty('background');
        if (statusEl) statusEl.style.color = '';
      }
      if (state === 'idle') {
        activeBtn.disabled = false;
        activeBtn.style.cursor = 'pointer';
        activeBtn.style.removeProperty('background');
        if (statusEl) statusEl.style.color = '';
      }
      if (state === 'error') { 
          activeBtn.style.setProperty('background', '#dc2626', 'important'); 
          activeBtn.disabled = false; 
          activeBtn.style.cursor = 'pointer'; 
          if (statusEl) statusEl.style.color = '#f87171';
      }
      if (state === 'success') { 
          activeBtn.style.setProperty('background', '#047857', 'important'); 
          activeBtn.classList.add('sdl-pulse-success'); 
          activeBtn.disabled = true;
          if (statusEl) statusEl.style.color = '#34d399';
      }
    }
  },
  updateProgress: (percent, text) => {
    const fill = document.getElementById('sdl-progress-fill');
    const activeBtn = document.getElementById(AppState.activeBtnId) || document.getElementById('sdl-action-btn');
    const statusEl = document.getElementById('sdl-progress-status');

    if (fill) fill.style.width = `${percent}%`;
    if (statusEl && text) statusEl.innerText = text;
    const labelEl = Interface._getButtonLabelEl(activeBtn);
    if (text && labelEl) {
      if (activeBtn && !activeBtn.dataset.origLabel) {
        activeBtn.dataset.origLabel = labelEl.innerText;
      }
      labelEl.innerText = text;
    }
  }
};

// --- Relay Listener for Background Updates ---
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === "update_autopilot_ui") {
    // Sync with overlay UI
    const pct = Math.min(100, (request.step / 4) * 100);
    const isFinalSuccess = request.type === 'success' && request.step >= 4;
    Interface.updateProgress(pct, request.status || request.title);
    Interface.toggleFocusTabBtn(!!request.showTabBtn && !isFinalSuccess && request.type !== 'error');
    
    if (isFinalSuccess) {
      Interface.updateState('success', request.status || 'Başarılı!');
      const finishedBtnId = AppState.activeBtnId;
      setTimeout(() => {
        AppState.isProcessing = false;
        Interface.resetButton(finishedBtnId);
      }, 3000);
    } else if (request.type === 'error') {
      Interface.updateState('error', request.title || 'Hata oluştu');
      AppState.isProcessing = false;
    } else {
      Interface.updateState('loading', request.status || request.title);
    }
  } else if (request.action === "autopilot_closed") {
    AppState.isProcessing = false;
    Interface.resetButton(AppState.activeBtnId);
  }
});

window.initSDL = () => { Interface.render(); };

// El intervalo verifica que el contexto de la extensión siga válido antes
// de llamar a la API. Si no, se detiene para no generar errores en consola.
if (window.SDL_Started) {
  window.initSDL();
} else {
  window.SDL_Started = true;
  const sdlInterval = setInterval(() => {
    // Verificar si el runtime sigue activo
    try {
      if (!chrome.runtime?.id) {
        clearInterval(sdlInterval);
        return;
      }
    } catch (e) {
      clearInterval(sdlInterval);
      return;
    }
    const id = Utils.getDocumentId();
    if (id && !document.getElementById('sdl-overlay')) Interface.render();
  }, 2000);
}
