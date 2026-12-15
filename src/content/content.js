/**
 * AVIM xKey Content Script Entry Point
 * Listens for key events, coordinates IME diacritic transformation, macro expansion,
 * and on-page floating Gboard-style Next-Word Prediction & Auto-Complete suggestions.
 *
 * @license Apache-2.0
 */

import { AvimEngine } from '../engine/avim.js';
import { MacroEngine, DEFAULT_MACROS } from '../engine/macro.js';
import { DEFAULT_SETTINGS } from '../engine/config.js';
import {
  IME_METHOD,
  TONE_STYLE,
  isDelimiter,
  isUrlOrEmailOrCode,
  isDeveloperCheatContext,
  isImeCompositionEvent,
  shouldSuppressMacroInTechnicalContext,
  isLeadingSlashCommandToken
} from '../engine/key-codes.js';
import { DomObserver } from './dom-observer.js';
import { TextReplacer, ZERO_WIDTH_TRAILING_RE } from './text-replacer.js';
import { autoCompleteEngine } from '../engine/autocomplete.js';
import { userDictionary, reverseVietnameseWord } from '../engine/dictionary.js';
import { getVietnameseWordSet } from '../engine/vietnamese-words.js';
import { EMOJI_MAP, checkEmojiShortcut } from '../engine/emoji.js';

class AvimContentScript {
  constructor() {
    this.domObserver = new DomObserver();
    this.textReplacer = new TextReplacer();

    this.settings = {
      ...DEFAULT_SETTINGS,
      method: IME_METHOD.AUTO,
      toneStyle: TONE_STYLE.CLASSIC,
      macros: DEFAULT_MACROS
    };

    this.lastCtrlTime = 0;
    this.previousMethod = IME_METHOD.AUTO;

    // Suggestion state
    this.activeSuggestions = [];
    this.selectedSuggestionIndex = 0;
    this.activeSuggestionType = 'autocomplete'; // 'autocomplete' | 'nextword'
    this.activeWordPrefix = '';
    this.lastWordBeforeDelimiter = '';
    this.secondLastWordBeforeDelimiter = '';
    this.currentTarget = null;
    this.suggestionHost = null;
    this.suggestionShadow = null;
    this.suggestionBar = null;
    this.ghostTextEl = null;
    this.caretMirror = null;
    this.caretMarker = null;
    this.suggestionInactivityTimeout = null;
    this.suggestionInactivityMs = 2800; // Auto-dismiss after 2.8s of inactivity

    // Automatic User Habit Learning:
    // Tracks words that got unwanted Vietnamese diacritics and were completely erased.
    // If erased 2 or more times, automatically adds the raw word to userDictionary so it won't receive accents again.
    this.erasedWordHabits = new Map();

    this.avimEngine = new AvimEngine({
      method: this.settings.method,
      toneStyle: this.settings.toneStyle,
      spellCheck: this.settings.spellCheck,
      quickConsonants: this.settings.quickConsonants,
      extendedInitialConsonants: this.settings.extendedInitialConsonants,
      autoRestoreEnglish: this.settings.autoRestoreEnglish,
      escRevert: this.settings.escRevert,
      phonologyRules: this.settings.phonologyRules,
      typeW2U: true,
      wToUEnabled: this.settings.wToUEnabled !== false,
      smartHorn: this.settings.smartHorn !== false
    });

    this.macroEngine = new MacroEngine(this.settings.macros, {
      enabled: this.settings.macroEnabled,
      autoUndo: this.settings.autoUndo
    });

    this.init();
  }

  init() {
    this.bindEvents();
    this.listenMessages();
    this.loadSettings();

    // Lazy-load: do not mount the Shadow DOM suggestion host until suggestions are actually needed.
    // This avoids injecting UI into every page and prevents unnecessary MutationObserver/DOM work.
  }

  async loadSettings() {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.sync) {
      try {
        const stored = await chrome.storage.sync.get(['avim_settings', 'avim_macros', 'avim_domain_methods']);
        if (stored.avim_settings) {
          Object.assign(this.settings, stored.avim_settings);
        }
        if (stored.avim_domain_methods) {
          this.settings.domainMethods = stored.avim_domain_methods;
        }
        if (stored.avim_macros) {
          this.settings.macros = stored.avim_macros;
        }
      } catch {
        // Fallback to defaults
      }
    }

    // Check Per-Domain Memory (remember IME state for this website domain)
    if (this.settings.perDomainMemory !== false && typeof window !== 'undefined' && window.location) {
      const hostname = window.location.hostname.toLowerCase();
      if (this.settings.domainMethods && typeof this.settings.domainMethods[hostname] === 'number') {
        this.settings.method = this.settings.domainMethods[hostname];
      }
    }

    // Load shared on-device habit model, user custom dictionary & persistent habit counts
    try {
      await Promise.all([
        userDictionary.loadFromStorage(),
        this.loadHabitCountsFromStorage()
      ]);
    } catch {}
    // Lazy-load autocomplete learned model in the background to avoid blocking initial settings load
    try { autoCompleteEngine.loadFromStorage?.().catch?.(() => {}); } catch {}
    this.applySettings();
  }

  applySettings() {
    this.avimEngine.setMethod(this.settings.method);
    this.avimEngine.setToneStyle(this.settings.toneStyle);
    this.avimEngine.setSpellCheck(this.settings.spellCheck);
    this.avimEngine.setQuickConsonants(this.settings.quickConsonants);
    this.avimEngine.setExtendedInitialConsonants(this.settings.extendedInitialConsonants);
    this.avimEngine.setQuickTelex(this.settings.quickTelex !== false);
    this.avimEngine.setAutoRestoreEnglish(this.settings.autoRestoreEnglish !== false);
    this.avimEngine.setEscRevert(this.settings.escRevert !== false);
    this.avimEngine.setPhonologyRules(this.settings.phonologyRules !== false);
    this.avimEngine.setAutoHarmonizeCase(this.settings.autoHarmonizeCase === true);
    // Non-Start is now the fixed internal policy (initial w stays Latin); the user-facing
    // switch is wToUEnabled. Ignore a stale `typeW2U:false` left by the previous UI build.
    this.avimEngine.setTypeW2U(true);
    this.avimEngine.setWToUEnabled(this.settings.wToUEnabled !== false);
    this.avimEngine.setSmartHorn(this.settings.smartHorn !== false);

    this.macroEngine.enabled = this.settings.macroEnabled;
    this.macroEngine.autoUndo = this.settings.autoUndo;
    if (this.settings.macros) {
      this.macroEngine.loadMacros(this.settings.macros);
    }

    if (typeof autoCompleteEngine.setEnabled === 'function') {
      autoCompleteEngine.setEnabled(this.settings.autoCompleteEnabled !== false);
    } else {
      autoCompleteEngine.enabled = this.settings.autoCompleteEnabled !== false;
    }
    if (typeof autoCompleteEngine.setNextWordEnabled === 'function') {
      autoCompleteEngine.setNextWordEnabled(this.settings.nextWordEnabled !== false);
    } else {
      autoCompleteEngine.nextWordEnabled = this.settings.nextWordEnabled !== false;
    }
    if (typeof autoCompleteEngine.setLearningEnabled === 'function') {
      autoCompleteEngine.setLearningEnabled(this.settings.gboardLearningEnabled !== false);
    } else if (autoCompleteEngine.learnedModel) {
      autoCompleteEngine.learnedModel.learningEnabled = this.settings.gboardLearningEnabled !== false;
    }

    this.domObserver.setBlacklistedDomains(this.settings.blacklistedDomains || []);
  }

  listenMessages() {
    const runtime = (typeof browser !== 'undefined' && browser.runtime) ? browser.runtime : ((typeof chrome !== 'undefined' && chrome.runtime) ? chrome.runtime : null);
    if (runtime && runtime.onMessage) {
      runtime.onMessage.addListener((message, sender, sendResponse) => {
        if (message.type === 'SETTINGS_UPDATED') {
          const oldMethod = this.settings.method;
          if (message.settings) Object.assign(this.settings, message.settings);
          if (message.domainMethods && typeof message.domainMethods === 'object') {
            this.settings.domainMethods = message.domainMethods;
            const host = (typeof window !== 'undefined' && window.location) ? window.location.hostname : '';
            if (this.settings.perDomainMemory !== false && host && message.domainMethods[host] !== undefined) {
              this.settings.method = message.domainMethods[host];
            }
          }
          if (message.macros) this.settings.macros = message.macros;
          if (message.userDictionary && Array.isArray(message.userDictionary)) {
            userDictionary.loadWords(message.userDictionary);
          }
          if (message.settings || message.macros || message.userDictionary || message.domainMethods) {
            this.applySettings();
          }
          // If turning ON from OFF via popup or global shortcut, trigger word rescue
          if (oldMethod === IME_METHOD.OFF && this.settings.method !== IME_METHOD.OFF) {
            this.performOnActivationWordRescue();
          }
          sendResponse({ success: true });
        }
        if (message.type === 'USER_DICT_UPDATED') {
          if (Array.isArray(message.words)) {
            userDictionary.loadWords(message.words);
          } else {
            userDictionary.loadFromStorage();
          }
          sendResponse({ success: true });
        }
        if (message.type === 'GET_STATUS') {
          sendResponse({
            method: this.settings.method,
            macroEnabled: this.settings.macroEnabled
          });
        }
      });
    }

    // Direct storage listener as fallback for cross-context sync
    const storageApi = (typeof browser !== 'undefined' && browser.storage) ? browser.storage : ((typeof chrome !== 'undefined' && chrome.storage) ? chrome.storage : null);
    if (storageApi && storageApi.onChanged) {
      storageApi.onChanged.addListener((changes, areaName) => {
        if (changes.avim_user_dictionary) {
          const newWords = changes.avim_user_dictionary.newValue;
          if (Array.isArray(newWords)) {
            userDictionary.loadWords(newWords);
          }
        }
      });
    }
  }

  bindEvents() {
    document.addEventListener('keydown', this.handleKeyDown.bind(this), true);
    
    // Guard against Chromium / macOS beforeinput leak when keydown was prevented by IME transformation
    this._blockedKeys = new Map(); // char -> timestamp
    document.addEventListener('beforeinput', (event) => {
      // Never block text produced by an OS/browser IME (Pinyin, Kana, ...).
      if (isImeCompositionEvent(event)) return;
      if (event.data && this._blockedKeys && this._blockedKeys.has(event.data)) {
        const ts = this._blockedKeys.get(event.data);
        if (ts && (Date.now() - ts) < 80) {
          event.preventDefault();
          event.stopPropagation();
          if (typeof event.stopImmediatePropagation === 'function') {
            event.stopImmediatePropagation();
          }
        }
        this._blockedKeys.delete(event.data);
      }
    }, true);

    // MDN: let the OS/browser IME own composition. Reset our Telex session so a
    // foreign composition cannot be completed later by a Vietnamese delimiter.
    document.addEventListener('compositionstart', () => {
      if (this._blockedKeys) this._blockedKeys.clear();
      this.hideSuggestions();
      this.avimEngine.resetWordSession();
      this.lastWordBeforeDelimiter = '';
      this.secondLastWordBeforeDelimiter = '';
    }, true);
    document.addEventListener('compositionend', () => {
      this.avimEngine.resetWordSession();
    }, true);

    document.addEventListener('click', (e) => {
      if (this.suggestionHost && !this.suggestionHost.contains(e.target)) {
        this.hideSuggestions();
      }
    }, true);
    document.addEventListener('mouseup', (e) => {
      const target = e.target;
      if (!target || !this.domObserver.isEligibleTarget(target)) return;
      setTimeout(() => this.syncWordSessionAtCaret(target), 0);
    }, true);
    // Record word when leaving an input field
    document.addEventListener('focusout', (e) => {
      const target = e.target;
      if (!target || !this.domObserver.isEligibleTarget(target)) return;
      const isNative = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
      const wordInfo = isNative
        ? this.textReplacer.extractNativeWordBuffer(target)
        : this.textReplacer.extractContentEditableWordBuffer();
      if (wordInfo && wordInfo.word) {
        if (this.lastWordBeforeDelimiter && this.lastWordBeforeDelimiter !== wordInfo.word) {
          autoCompleteEngine.recordWordTransition(this.lastWordBeforeDelimiter, wordInfo.word);
        }
        autoCompleteEngine.recordWordUsage(wordInfo.word);
      }
    }, true);
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('blur', () => this.hideSuggestions());
    }
  }

  /* ========================================================================
   * Gboard Floating Suggestion Bar (Shadow DOM Encapsulated)
   * ======================================================================== */

  initSuggestionHost() {
    const mount = document.body || document.documentElement;
    if (this.suggestionHost) {
      if (!this.suggestionHost.isConnected && mount) {
        mount.appendChild(this.suggestionHost);
      }
      return;
    }
    if (!mount) {
      if (typeof document !== 'undefined' && document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => this.initSuggestionHost(), { once: true });
      }
      return;
    }

    this.suggestionHost = document.createElement('div');
    this.suggestionHost.id = '__avim_gboard_host__';
    Object.assign(this.suggestionHost.style, {
      position: 'absolute',
      top: '0',
      left: '0',
      width: '100%',
      height: '0',
      overflow: 'visible',
      zIndex: '2147483647',
      pointerEvents: 'none'
    });

    this.suggestionShadow = this.suggestionHost.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      .gboard-bar {
        position: absolute;
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 5px 8px;
        border-radius: 20px;
        background: rgba(15, 23, 42, 0.95);
        border: 1px solid rgba(56, 189, 248, 0.4);
        backdrop-filter: blur(10px);
        box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.6), 0 0 0 1px rgba(255, 255, 255, 0.08);
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        font-size: 12px;
        pointer-events: auto;
        user-select: none;
        transition: opacity 0.15s ease, transform 0.15s ease;
        max-width: 90vw;
        overflow-x: auto;
      }
      .gboard-bar.hidden {
        display: none;
      }
      .gboard-title {
        color: #94a3b8;
        font-size: 11px;
        display: flex;
        align-items: center;
        gap: 4px;
        padding-left: 4px;
        padding-right: 2px;
        font-weight: 500;
        white-space: nowrap;
      }
      .gboard-chip {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 4px 10px;
        border-radius: 12px;
        background: rgba(30, 41, 59, 0.85);
        border: 1px solid rgba(71, 85, 105, 0.5);
        color: #f8fafc;
        font-weight: 500;
        cursor: pointer;
        transition: all 0.12s ease;
        white-space: nowrap;
      }
      .gboard-chip:hover, .gboard-chip.selected {
        background: #0284c7;
        border-color: #38bdf8;
        color: #ffffff;
        transform: translateY(-1px);
        box-shadow: 0 4px 12px rgba(2, 132, 199, 0.4);
      }
      .gboard-chip.is-learned {
        border-color: rgba(16, 185, 129, 0.5);
        background: rgba(6, 78, 59, 0.4);
        color: #6ee7b7;
      }
      .gboard-chip.is-learned:hover {
        background: #059669;
        border-color: #10b981;
        color: #ffffff;
      }
      .gboard-badge {
        font-size: 9px;
        padding: 1px 4px;
        border-radius: 4px;
        background: rgba(255, 255, 255, 0.12);
        color: #cbd5e1;
        font-weight: 600;
      }
      .gboard-hint {
        font-size: 9px;
        font-family: monospace;
        font-weight: bold;
        background: rgba(56, 189, 248, 0.2);
        color: #38bdf8;
        padding: 1px 4px;
        border-radius: 3px;
        border: 1px solid rgba(56, 189, 248, 0.35);
      }
      .gboard-chip:hover .gboard-hint {
        background: rgba(255, 255, 255, 0.3);
        color: #ffffff;
        border-color: #ffffff;
      }
      .openviet-ghost-text {
        position: fixed;
        pointer-events: none;
        z-index: 2147483647;
        color: #94a3b8;
        opacity: 0.58;
        white-space: pre;
        line-height: inherit;
        font-family: inherit;
        font-size: inherit;
        user-select: none;
        -webkit-user-select: none;
        transition: opacity 0.1s ease;
      }
      .openviet-ghost-text.hidden {
        display: none;
      }
      .openviet-ghost-text .ghost-badge {
        display: inline-block;
        margin-left: 6px;
        font-size: 10px;
        padding: 1px 4px;
        border-radius: 3px;
        background: rgba(148, 163, 184, 0.25);
        color: #cbd5e1;
        font-family: monospace;
        vertical-align: middle;
      }
    `;

    this.suggestionBar = document.createElement('div');
    this.suggestionBar.className = 'gboard-bar hidden';

    this.ghostTextEl = document.createElement('div');
    this.ghostTextEl.className = 'openviet-ghost-text hidden';

    // Isolated Caret Mirror for measuring input/textarea cursor coordinates inside Shadow DOM
    this.caretMirror = document.createElement('div');
    this.caretMirror.className = 'openviet-caret-mirror';
    this.caretMirror.style.position = 'fixed';
    this.caretMirror.style.visibility = 'hidden';
    this.caretMirror.style.top = '0px';
    this.caretMirror.style.left = '0px';
    this.caretMirror.style.pointerEvents = 'none';
    this.caretMirror.style.zIndex = '-99999';

    this.caretMarker = document.createElement('span');
    this.caretMarker.textContent = '|';

    // Pause auto-dismiss when hovering over suggestions
    this.suggestionBar.addEventListener('mouseenter', () => {
      if (this.suggestionInactivityTimeout) {
        clearTimeout(this.suggestionInactivityTimeout);
        this.suggestionInactivityTimeout = null;
      }
    });
    this.suggestionBar.addEventListener('mouseleave', () => {
      this.resetSuggestionInactivityTimer();
    });

    this.suggestionShadow.appendChild(style);
    this.suggestionShadow.appendChild(this.suggestionBar);
    this.suggestionShadow.appendChild(this.ghostTextEl);
    this.suggestionShadow.appendChild(this.caretMirror);
    mount.appendChild(this.suggestionHost);
  }

  resetSuggestionInactivityTimer() {
    if (this.suggestionInactivityTimeout) {
      clearTimeout(this.suggestionInactivityTimeout);
      this.suggestionInactivityTimeout = null;
    }
    if (this.isSuggestionsVisible()) {
      this.suggestionInactivityTimeout = setTimeout(() => {
        this.hideSuggestions();
      }, this.suggestionInactivityMs);
    }
  }

  getCaretCoordinates(target) {
    if (!target) return null;
    const isNative = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;

    if (isNative) {
      try {
        const pos = target.selectionStart ?? target.value.length;
        const rect = target.getBoundingClientRect();
        const style = window.getComputedStyle(target);

        // Use isolated mirror element inside Shadow DOM to prevent triggering page MutationObservers
        if (!this.caretMirror) {
          this.initSuggestionHost();
        }
        const mirror = this.caretMirror;
        if (!mirror) return { left: rect.left, top: rect.top, height: rect.height || 20 };

        mirror.style.whiteSpace = target instanceof HTMLTextAreaElement ? 'pre-wrap' : 'pre';
        mirror.style.wordWrap = 'break-word';
        mirror.style.font = style.font;
        mirror.style.fontSize = style.fontSize;
        mirror.style.fontFamily = style.fontFamily;
        mirror.style.fontWeight = style.fontWeight;
        mirror.style.letterSpacing = style.letterSpacing;
        mirror.style.lineHeight = style.lineHeight;
        mirror.style.padding = style.padding;
        mirror.style.border = style.border;
        mirror.style.boxSizing = style.boxSizing;
        mirror.style.width = `${target.clientWidth}px`;

        const textBefore = target.value.slice(0, pos);
        mirror.textContent = textBefore;

        if (!this.caretMarker) {
          this.caretMarker = document.createElement('span');
          this.caretMarker.textContent = '|';
        }
        mirror.appendChild(this.caretMarker);

        const markerRect = this.caretMarker.getBoundingClientRect();
        const mirrorRect = mirror.getBoundingClientRect();
        mirror.textContent = ''; // Clean up text after measurement

        const scrollLeft = target.scrollLeft || 0;
        const scrollTop = target.scrollTop || 0;

        const left = rect.left + (markerRect.left - mirrorRect.left) - scrollLeft;
        const top = rect.top + (markerRect.top - mirrorRect.top) - scrollTop;
        const height = markerRect.height || parseInt(style.fontSize, 10) || 16;

        return { left, top, height };
      } catch {
        const rect = target.getBoundingClientRect();
        return { left: rect.left, top: rect.top, height: rect.height || 20 };
      }
    } else if (target.isContentEditable) {
      const sel = window.getSelection();
      if (sel && sel.rangeCount) {
        const range = sel.getRangeAt(0);
        let rect = range.getBoundingClientRect();

        // If collapsed range rect has 0 width or height (happens at line start or empty lines)
        if (!rect || (rect.width === 0 && rect.height === 0)) {
          // Never mutate DOM inside complex rich editors (CKEditor/Slate) as inserting a temporary node
          // permanently splits text nodes and corrupts editor model/caret position.
          const parentEl = range.startContainer.nodeType === Node.ELEMENT_NODE
            ? range.startContainer
            : range.startContainer.parentElement;
          if (parentEl) {
            rect = parentEl.getBoundingClientRect();
          }
        }

        if (rect && rect.top > 0) {
          return { left: rect.left, top: rect.top, height: rect.height || 20 };
        }
      }
      const rect = target.getBoundingClientRect();
      return { left: rect.left, top: rect.top, height: rect.height || 20 };
    }
    return null;
  }

  showGhostText(target, candidate, type, query = '') {
    if (!candidate || !this.ghostTextEl) return;

    const currentWord = query || '';
    let ghostSuffix = '';
    if (type === 'autocomplete') {
      if (candidate.toLowerCase().startsWith(currentWord.toLowerCase())) {
        ghostSuffix = candidate.slice(currentWord.length);
      } else {
        ghostSuffix = ' ' + candidate;
      }
    } else {
      // Next-word prediction ghost text
      ghostSuffix = (currentWord.endsWith(' ') ? '' : ' ') + candidate;
    }

    if (!ghostSuffix) {
      this.hideSuggestions();
      return;
    }

    const coords = this.getCaretCoordinates(target);
    if (!coords) {
      this.hideSuggestions();
      return;
    }

    this.ghostTextEl.textContent = '';
    const textNode = document.createTextNode(ghostSuffix);
    this.ghostTextEl.appendChild(textNode);

    const badge = document.createElement('span');
    badge.className = 'ghost-badge';
    badge.textContent = 'Tab ⇥';
    this.ghostTextEl.appendChild(badge);

    // Copy typography from target to ensure seamless inline appearance
    try {
      const style = window.getComputedStyle(target);
      this.ghostTextEl.style.fontFamily = style.fontFamily;
      this.ghostTextEl.style.fontSize = style.fontSize;
      this.ghostTextEl.style.fontWeight = style.fontWeight;
      this.ghostTextEl.style.letterSpacing = style.letterSpacing;
      this.ghostTextEl.style.lineHeight = style.lineHeight;
    } catch (_) {}

    this.ghostTextEl.style.top = `${coords.top}px`;
    this.ghostTextEl.style.left = `${coords.left}px`;
    this.ghostTextEl.classList.remove('hidden');

    this.resetSuggestionInactivityTimer();
  }

  showSuggestions(target, items, type, query = '') {
    if (!items || items.length === 0) {
      this.hideSuggestions();
      return;
    }

    const visibleItems = items.slice(0, 5);
    this.activeSuggestions = visibleItems;
    this.selectedSuggestionIndex = 0;
    this.activeSuggestionType = type;
    this.activeWordPrefix = query;
    this.currentTarget = target;

    // Check suggestion style before mounting the lazy host: with suggestions off,
    // no shadow DOM / caret mirror should be injected into the page at all.
    if (this.settings.suggestionStyle === 'off') {
      this.hideSuggestions();
      return;
    }

    if (!this.suggestionBar) this.initSuggestionHost();
    if (!this.suggestionBar) return;

    if (this.settings.suggestionStyle === 'ghost_text') {
      if (this.suggestionBar) this.suggestionBar.classList.add('hidden');
      const topCandidate = visibleItems[0]?.word;
      this.showGhostText(target, topCandidate, type, query);
      return;
    }

    if (this.ghostTextEl) {
      this.ghostTextEl.classList.add('hidden');
      this.ghostTextEl.textContent = '';
    }

    this.suggestionBar.textContent = '';

    // Title label
    const titleEl = document.createElement('div');
    titleEl.className = 'gboard-title';
    const mainSpan = document.createElement('span');
    mainSpan.textContent = type === 'nextword' ? '✨ Kế tiếp:' : '✦ Gợi ý:';
    const hintSpan = document.createElement('span');
    hintSpan.className = 'gboard-nav-hint';
    hintSpan.style.color = '#94a3b8';
    hintSpan.style.fontSize = '10px';
    hintSpan.style.fontWeight = 'normal';
    hintSpan.style.marginLeft = '4px';
    hintSpan.textContent = ' [↓/↑ hoặc Tab: duyệt • Enter: chọn • Esc: ẩn]';
    titleEl.appendChild(mainSpan);
    titleEl.appendChild(hintSpan);
    this.suggestionBar.appendChild(titleEl);

    visibleItems.forEach((item, idx) => {
      const chip = document.createElement('div');
      chip.className = `gboard-chip ${item.type === 'learned' ? 'is-learned' : ''} ${idx === this.selectedSuggestionIndex ? 'selected' : ''}`;
      chip.setAttribute('role', 'button');
      chip.setAttribute('aria-selected', idx === this.selectedSuggestionIndex ? 'true' : 'false');

      const text = document.createElement('span');
      text.textContent = item.word;
      chip.appendChild(text);

      if (item.displayType && item.displayType !== 'Từ đơn') {
        const badge = document.createElement('span');
        badge.className = 'gboard-badge';
        badge.textContent = item.displayType;
        chip.appendChild(badge);
      }

      if (idx === this.selectedSuggestionIndex) {
        const hint = document.createElement('span');
        hint.className = 'gboard-hint';
        hint.textContent = 'Enter ↵';
        chip.appendChild(hint);
      }

      // Prevent target blur on click
      chip.addEventListener('mousedown', (e) => e.preventDefault());
      chip.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.applySuggestion(item.word);
      });

      this.suggestionBar.appendChild(chip);
    });

    // Positioning near target element with Smart Viewport Edge Detection
    try {
      const rect = target.getBoundingClientRect();
      const scrollX = window.scrollX || window.pageXOffset;
      const scrollY = window.scrollY || window.pageYOffset;
      const ribbonWidth = this.suggestionBar.offsetWidth || 340;
      const ribbonHeight = this.suggestionBar.offsetHeight || 38;

      let top = rect.bottom + scrollY + 4;
      let left = rect.left + scrollX;

      // Vertical flip: if near bottom edge of viewport, flip above the target
      if (rect.bottom + ribbonHeight + 8 > window.innerHeight && rect.top > ribbonHeight + 8) {
        top = rect.top + scrollY - ribbonHeight - 4;
      }

      // Horizontal clamp: prevent overflowing off right or left edge of screen
      const maxLeft = (window.scrollX || 0) + window.innerWidth - ribbonWidth - 12;
      const minLeft = (window.scrollX || 0) + 12;
      left = Math.max(minLeft, Math.min(left, maxLeft));

      this.suggestionBar.style.top = `${top}px`;
      this.suggestionBar.style.left = `${left}px`;
      this.suggestionBar.classList.remove('hidden');
    } catch {
      this.suggestionBar.classList.remove('hidden');
    }

    // Start auto-dismiss inactivity timer
    this.resetSuggestionInactivityTimer();
  }

  updateSuggestionHighlight() {
    if (!this.suggestionBar) return;
    const chips = this.suggestionBar.querySelectorAll('.gboard-chip');
    chips.forEach((chip, idx) => {
      const isSelected = idx === this.selectedSuggestionIndex;
      if (isSelected) {
        chip.classList.add('selected');
        chip.setAttribute('aria-selected', 'true');
        let hint = chip.querySelector('.gboard-hint');
        if (!hint) {
          hint = document.createElement('span');
          hint.className = 'gboard-hint';
          chip.appendChild(hint);
        }
        hint.textContent = 'Enter ↵';
      } else {
        chip.classList.remove('selected');
        chip.setAttribute('aria-selected', 'false');
        const hint = chip.querySelector('.gboard-hint');
        if (hint) {
          hint.remove();
        }
      }
    });

    const selectedChip = chips[this.selectedSuggestionIndex];
    if (selectedChip && typeof selectedChip.scrollIntoView === 'function') {
      selectedChip.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }

    // Reset inactivity timer when user cycles
    this.resetSuggestionInactivityTimer();
  }

  hideSuggestions() {
    if (this.suggestionInactivityTimeout) {
      clearTimeout(this.suggestionInactivityTimeout);
      this.suggestionInactivityTimeout = null;
    }
    if (this.suggestionBar) {
      this.suggestionBar.classList.add('hidden');
    }
    if (this.ghostTextEl) {
      this.ghostTextEl.classList.add('hidden');
      this.ghostTextEl.textContent = '';
    }
    this.activeSuggestions = [];
    this.selectedSuggestionIndex = 0;
  }

  isSuggestionsVisible() {
    const isRibbonVisible = this.suggestionBar && !this.suggestionBar.classList.contains('hidden');
    const isGhostVisible = this.ghostTextEl && !this.ghostTextEl.classList.contains('hidden');
    return (isRibbonVisible || isGhostVisible) && this.activeSuggestions.length > 0;
  }

  applySuggestion(chosenWord) {
    if (!this.currentTarget || !chosenWord) return;
    const target = this.currentTarget;
    const isNative = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;

    if (this.activeSuggestionType === 'autocomplete') {
      const wordInfo = isNative
        ? this.textReplacer.extractNativeWordBuffer(target)
        : this.textReplacer.extractContentEditableWordBuffer();

      const textToInsert = chosenWord + ' ';
      if (isNative && wordInfo) {
        this.textReplacer.replaceInNativeInput(
          target,
          wordInfo.startIndex,
          wordInfo.endIndex,
          textToInsert
        );
      } else if (wordInfo) {
        this.textReplacer.replaceInContentEditable(
          target,
          wordInfo.word,
          textToInsert
        );
      }

      autoCompleteEngine.recordWordUsage(chosenWord);
      this.secondLastWordBeforeDelimiter = this.lastWordBeforeDelimiter;
      this.lastWordBeforeDelimiter = chosenWord;

      // Predict next word for the completed word!
      if (this.settings.nextWordEnabled !== false) {
        const nextWords = autoCompleteEngine.getNextWordSuggestions(chosenWord, 4, this.secondLastWordBeforeDelimiter);
        if (nextWords.length > 0) {
          this.showSuggestions(target, nextWords, 'nextword');
          return;
        }
      }
      this.hideSuggestions();
    } else {
      // Next-Word Prediction Insertion
      let needsLeadingSpace = false;
      if (isNative) {
        const pos = target.selectionStart ?? target.value.length;
        const before = target.value.slice(0, pos);
        needsLeadingSpace = before.length > 0 && !before.endsWith(' ') && !before.endsWith('\n');
      } else {
        const sel = window.getSelection();
        if (sel && sel.rangeCount) {
          const range = sel.getRangeAt(0);
          const node = range.startContainer;
          if (node.nodeType === Node.TEXT_NODE) {
            const before = (node.textContent || '').slice(0, range.startOffset);
            needsLeadingSpace = before.length > 0 && !before.endsWith(' ') && !before.endsWith('\n');
          }
        }
      }

      const textToInsert = (needsLeadingSpace ? ' ' : '') + chosenWord + ' ';

      if (isNative) {
        const pos = target.selectionStart ?? target.value.length;
        this.textReplacer.replaceInNativeInput(target, pos, pos, textToInsert);
      } else {
        this.textReplacer.replaceInContentEditable(target, '', textToInsert);
      }

      // Record learned transition: lastWord -> chosenWord
      if (this.lastWordBeforeDelimiter) {
        autoCompleteEngine.recordWordTransition(this.lastWordBeforeDelimiter, chosenWord, this.secondLastWordBeforeDelimiter);
      }
      autoCompleteEngine.recordWordUsage(chosenWord);
      this.secondLastWordBeforeDelimiter = this.lastWordBeforeDelimiter;
      this.lastWordBeforeDelimiter = chosenWord;

      // Continuously predict the subsequent word
      if (this.settings.nextWordEnabled !== false) {
        const nextWords = autoCompleteEngine.getNextWordSuggestions(chosenWord, 4, this.secondLastWordBeforeDelimiter);
        if (nextWords.length > 0) {
          this.showSuggestions(target, nextWords, 'nextword');
          return;
        }
      }
      this.hideSuggestions();
    }
  }

  /* ========================================================================
   * Key Event Dispatcher
   * ======================================================================== */

  handleKeyDown(event) {
    // Ctrl + Shift + U: Cycle case (lower -> UPPER -> Title) on current word
    if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && (event.key === 'u' || event.key === 'U')) {
      const target = this.domObserver.getActiveElement();
      if (this.domObserver.isEligibleTarget(target)) {
        const isNative = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
        const wordInfo = isNative
          ? this.textReplacer.extractNativeWordBuffer(target)
          : this.textReplacer.extractContentEditableWordBuffer();
        if (wordInfo && wordInfo.word) {
          event.preventDefault();
          event.stopPropagation();
          const w = wordInfo.word;
          const lower = w.toLowerCase();
          const upper = w.toUpperCase();
          const title = w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
          const nextCase = (w === lower) ? upper : (w === upper ? title : lower);
          if (isNative) {
            this.textReplacer.replaceInNativeInput(target, wordInfo.startIndex, wordInfo.endIndex, nextCase);
          } else {
            this.textReplacer.replaceInContentEditable(target, w, nextCase);
          }
          this.avimEngine.lastTransformed = nextCase;
          return;
        }
      }
    }

    // Escape resets Markdown backtick bypass state WITHOUT kicking user out of the input box
    if (event.key === 'Escape' && (this._inInlineCode || this._inFencedCode)) {
      this._inInlineCode = false;
      this._inFencedCode = false;
      this._consecutiveBackticks = 0;
      event.preventDefault();
      event.stopPropagation();
      if (typeof event.stopImmediatePropagation === 'function') {
        event.stopImmediatePropagation();
      }
      this.showHudToast('Đã thoát chế độ gõ Code (Bật lại Tiếng Việt)', true);
      return;
    }

    // Backtick FSM for Markdown & Code blocks (`...` and ```...```)
    if (this.settings.markdownCodeLock === true) {
      if (event.key === '`' && !event.ctrlKey && !event.altKey && !event.metaKey) {
        this._consecutiveBackticks = (this._consecutiveBackticks || 0) + 1;
        if (this._consecutiveBackticks === 3) {
          this._inFencedCode = !this._inFencedCode;
          this._inInlineCode = false;
          this._consecutiveBackticks = 0;
        } else {
          this._inInlineCode = !this._inInlineCode;
        }
        this.avimEngine.resetWordSession();
        return;
      }
      this._consecutiveBackticks = 0;
      if (event.key === 'Enter') {
        this._inInlineCode = false;
      }
      if (this._inInlineCode || this._inFencedCode) {
        return;
      }
    } else {
      this._inInlineCode = false;
      this._inFencedCode = false;
      this._consecutiveBackticks = 0;
    }

    // 0. Double-Ctrl Toggle Detection (Classic AVIM Feature)
    if (event.key === 'Control') {
      if (event.repeat) return;
      if (this.settings.ctrlToggleEnabled !== false) {
        const now = Date.now();
        if (now - this.lastCtrlTime < 400) {
          this.toggleMethod();
          this.lastCtrlTime = 0;
        } else {
          this.lastCtrlTime = now;
        }
      }
      return;
    } else {
      this.lastCtrlTime = 0;
    }

    // Fast exit if IME method is OFF: release 100% of keyboard events to the browser / web app
    if (this.settings.method === IME_METHOD.OFF) {
      return;
    }

    // ArrowUp / ArrowDown key: Cycle suggestions in Ribbon mode
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey && this.isSuggestionsVisible() && this.settings.suggestionStyle !== 'ghost_text') {
      const count = this.activeSuggestions.length;
      if (count > 0) {
        event.preventDefault();
        event.stopPropagation();
        if (event.key === 'ArrowUp') {
          this.selectedSuggestionIndex = (this.selectedSuggestionIndex - 1 + count) % count;
        } else {
          this.selectedSuggestionIndex = (this.selectedSuggestionIndex + 1) % count;
        }
        this.updateSuggestionHighlight();
        return;
      }
    }

    // Number keys 1-5 to pick suggestion directly in Ribbon mode (Alt+1..5 or Ctrl+1..5)
    if ((event.altKey || event.ctrlKey) && ['1', '2', '3', '4', '5'].includes(event.key) && this.isSuggestionsVisible() && this.settings.suggestionStyle !== 'ghost_text') {
      const idx = parseInt(event.key, 10) - 1;
      if (this.activeSuggestions[idx]) {
        event.preventDefault();
        event.stopPropagation();
        this.applySuggestion(this.activeSuggestions[idx].word);
        return;
      }
    }

    // Tab / Shift+Tab key: Cycle suggestions or accept Ghost Text
    if (event.key === 'Tab' && this.isSuggestionsVisible()) {
      event.preventDefault();
      event.stopPropagation();

      // If in ghost text mode: Tab instantly accepts top suggestion!
      if (this.settings.suggestionStyle === 'ghost_text') {
        const candidate = this.activeSuggestions[0]?.word;
        if (candidate) {
          this.applySuggestion(candidate);
        }
        return;
      }

      // Ribbon mode: cycle through suggestions
      const count = this.activeSuggestions.length;
      if (count > 0) {
        if (event.shiftKey) {
          // Cycle backward
          this.selectedSuggestionIndex = (this.selectedSuggestionIndex - 1 + count) % count;
        } else {
          // Cycle forward
          this.selectedSuggestionIndex = (this.selectedSuggestionIndex + 1) % count;
        }
        this.updateSuggestionHighlight();
      }
      return;
    }

    // Right Arrow key: When in ghost text mode, accept suggestion if cursor is at the end
    if (event.key === 'ArrowRight' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey && this.isSuggestionsVisible() && this.settings.suggestionStyle === 'ghost_text') {
      const candidate = this.activeSuggestions[0]?.word;
      if (candidate) {
        event.preventDefault();
        event.stopPropagation();
        this.applySuggestion(candidate);
        return;
      }
    }

    // Arrow / Home / End navigation: sync word session with 24-word ring at new caret position
    if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
      setTimeout(() => this.syncWordSessionAtCaret(this.domObserver.getActiveElement()), 0);
      return;
    }

    // Enter key: When suggestions are visible
    if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey && this.isSuggestionsVisible()) {
      // If the suggestion ribbon is in 'nextword' mode (predictive next word):
      // NEVER intercept Enter! In Telegram, Zalo, Messenger, Slack, hitting Enter sends the message.
      // Intercepting Enter to insert an unwanted lowercase next-word is disruptive.
      if (this.activeSuggestionType === 'nextword') {
        this.hideSuggestions();
        this.lastWordBeforeDelimiter = '';
      this.secondLastWordBeforeDelimiter = '';
        return; // Allow native Enter event to proceed and send message!
      }

      // If 'autocomplete' mode (user is actively typing a word like 'nghi' or ':ti'):
      event.preventDefault();
      event.stopPropagation();
      const candidate = this.activeSuggestions[this.selectedSuggestionIndex]?.word;
      if (candidate) {
        this.applySuggestion(candidate);
      }
      return;
    }

    // Enter key: Dismiss any suggestions and reset session before newline/send
    if (event.key === 'Enter') {
      this.hideSuggestions();
      this.lastWordBeforeDelimiter = '';
      this.secondLastWordBeforeDelimiter = '';
      const activeTarget = this.domObserver.getActiveElement();
      if (this.domObserver.isEligibleTarget(activeTarget)) {
        const isNative = activeTarget instanceof HTMLInputElement || activeTarget instanceof HTMLTextAreaElement;
        const wordInfo = isNative
          ? this.textReplacer.extractNativeWordBuffer(activeTarget)
          : this.textReplacer.extractContentEditableWordBuffer();
        if (wordInfo && wordInfo.word) {
          const currentWord = wordInfo.word;
          autoCompleteEngine.recordWordUsage(currentWord);
        }
      }
    }

    // Escape: Dismiss suggestion bar first and prevent bubbling to chat applications (e.g. Telegram)
    if (event.key === 'Escape' && this.isSuggestionsVisible()) {
      event.preventDefault();
      event.stopPropagation();
      this.hideSuggestions();
      return;
    }

    // Ctrl + Backspace: Whole-Word Erase (Clean, non-destructive, zero dangling accents)
    if (event.ctrlKey && event.key === 'Backspace' && !event.shiftKey && !event.altKey && !event.metaKey) {
      const target = this.domObserver.getActiveElement();
      if (this.domObserver.isEligibleTarget(target)) {
        if (this.handleWholeWordErase(target, event)) {
          return;
        }
      }
    }

    // Instant Retro-Rescue Hotkey (Ctrl+Shift+R or Alt+R):
    // Converts the word/token immediately before caret (or current selection) into Vietnamese or vice-versa
    if (
      this.settings.wordRescue !== false &&
      this.matchesShortcut(event, this.settings.flipWordShortcut || 'Alt+R')
    ) {
      const target = this.domObserver.getActiveElement();
      if (this.domObserver.isEligibleTarget(target)) {
        if (this.handleInstantRetroRescue(target, event)) {
          return;
        }
      }
    }

    // Ignore modifier combinations (Ctrl, Alt, Meta) except Shift
    if (event.ctrlKey || event.altKey || event.metaKey) {
      return;
    }

    // Trạm 1b: let an OS/browser IME own the keystroke (MDN recommendation).
    // Placed after shortcuts so Ctrl+Shift+U / Alt+R / Tab still work, but
    // before any Telex/VNI buffer, autocomplete or rich-editor DOM rewrite.
    if (isImeCompositionEvent(event)) {
      return;
    }

    const target = this.domObserver.getActiveElement();
    if (!this.domObserver.isEligibleTarget(target)) {
      return;
    }

    const key = event.key;

    // 1. ESC: Instant Word Revert (GoNhanh feature) or Rescue Revert
    if (key === 'Escape') {
      if (this.handleEscapeRevert(target, event)) {
        return;
      }
    }

    // 1b. Selection Accent Rescue (Ngó Sen / vnchKey feature)
    // When user selects a word/syllable and presses a tone key, apply tone to selection
    if (this.settings.wordRescue !== false && this.settings.method !== IME_METHOD.OFF && key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey) {
      if (this.handleSelectionAccentRescue(target, key, event)) {
        return;
      }
    }

    // 2. Backspace: check Macro Backtracking / Undo & Word Adoption
    if (key === 'Backspace') {
      this.hideSuggestions();

      // Backspace by Syllable: delete the entire active syllable buffer if enabled
      if (
        this.settings.backspaceBySyllable === true &&
        this._allowBackspaceBySyllable === true &&
        !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey &&
        this.avimEngine.currentWordRaw && this.avimEngine.currentWordRaw.length > 0
      ) {
        const isNative = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
        const wordInfo = isNative
          ? this.textReplacer.extractNativeWordBuffer(target)
          : this.textReplacer.extractContentEditableWordBuffer();
        if (wordInfo && wordInfo.word && wordInfo.word.length > 0) {
          event.preventDefault();
          event.stopPropagation();
          if (isNative) {
            this.textReplacer.replaceInNativeInput(target, wordInfo.startIndex, wordInfo.endIndex, '');
          } else {
            this.textReplacer.replaceInContentEditable(target, wordInfo.word, '');
          }
          this.avimEngine.resetWordSession();
          this._allowBackspaceBySyllable = false;
          this._backspaceSession = null;
          this._consecutiveBackspaces = 0;
          return;
        }
      }

      this._consecutiveBackspaces = (this._consecutiveBackspaces || 0) + 1;

      if (!this._backspaceSession) {
        this._backspaceSession = {
          raw: this.avimEngine.currentWordRaw || '',
          transformed: this.avimEngine.lastTransformed || '',
          initialLength: (this.avimEngine.lastTransformed || '').length,
          count: 0
        };
      }
      this._backspaceSession.count += 1;

      if (this.settings.debugTypingLog && this._consecutiveBackspaces >= 2) {
        if (this.avimEngine.lastTransformed && this.avimEngine.currentWordRaw) {
          this.recordTypingLog('backspace_delete', this.avimEngine.currentWordRaw, this.avimEngine.lastTransformed);
        }
      }

      if (this.handleBackspaceUndo(target, event)) {
        return;
      }
      if (this.avimEngine.currentWordRaw) {
        this.avimEngine.currentWordRaw = this.avimEngine.currentWordRaw.slice(0, -1);
      }

      // Check if user completely erased the entire word via consecutive backspaces
      if (
        this._backspaceSession &&
        this._backspaceSession.raw &&
        this._backspaceSession.transformed &&
        this._backspaceSession.initialLength > 0 &&
        this._backspaceSession.count >= this._backspaceSession.initialLength &&
        (!this.avimEngine.currentWordRaw || this.avimEngine.currentWordRaw.length === 0)
      ) {
        this.recordWordErase(this._backspaceSession.raw, this._backspaceSession.transformed);
        this._backspaceSession = null;
      }

      this.adoptWordBeforeBackspace(target, event);
    }

    // 3. Single character typing
    if (key.length === 1) {
      this._consecutiveBackspaces = 0;
      this._backspaceSession = null;
      this.handleCharacterInput(target, key, event);
    }
  }

  handleWholeWordErase(target, event) {
    const isNative = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
    const rawBefore = this.avimEngine.currentWordRaw || '';
    const transformedBefore = this.avimEngine.lastTransformed || '';

    if (isNative) {
      const pos = target.selectionStart ?? target.value.length;
      const textBefore = target.value.slice(0, pos);
      if (!textBefore) return false;

      // Match trailing whitespace + word boundary
      const match = textBefore.match(/(\s*[\p{L}\p{M}\p{N}_.:-]+|\s+|[^\s\p{L}\p{M}\p{N}]+)$/u);
      if (match) {
        event.preventDefault();
        const deleteLen = match[0].length;
        const startReplace = pos - deleteLen;
        this.textReplacer.replaceInNativeInput(target, startReplace, pos, '');
        if (rawBefore && transformedBefore) {
          this.recordWordErase(rawBefore, transformedBefore);
        }
        this.avimEngine.resetWordSession();
        this.lastWordBeforeDelimiter = '';
      this.secondLastWordBeforeDelimiter = '';
        this.hideSuggestions();
        return true;
      }
    } else if (target.isContentEditable) {
      const sel = window.getSelection();
      if (sel && sel.rangeCount) {
        const range = sel.getRangeAt(0);
        const node = range.startContainer;
        if (node.nodeType === Node.TEXT_NODE) {
          const text = node.textContent || '';
          const pos = range.startOffset;
          const textBefore = text.slice(0, pos);
          const match = textBefore.match(/(\s*[\p{L}\p{M}\p{N}_.:-]+|\s+|[^\s\p{L}\p{M}\p{N}]+)$/u);
          if (match) {
            event.preventDefault();
            const deleteLen = match[0].length;
            const startReplace = pos - deleteLen;
            const newText = text.slice(0, startReplace) + text.slice(pos);
            node.textContent = newText;
            const newRange = document.createRange();
            newRange.setStart(node, startReplace);
            newRange.collapse(true);
            sel.removeAllRanges();
            sel.addRange(newRange);
            this.textReplacer.dispatchSyntheticInput(target, '');
            if (rawBefore && transformedBefore) {
              this.recordWordErase(rawBefore, transformedBefore);
            }
            this.avimEngine.resetWordSession();
            this.lastWordBeforeDelimiter = '';
      this.secondLastWordBeforeDelimiter = '';
            this.hideSuggestions();
            return true;
          }
        }
      }
    }
    return false;
  }

  shouldAutoCapitalize(target) {
    const isNative = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
    let textBefore = '';
    if (isNative) {
      const pos = target.selectionStart ?? 0;
      textBefore = target.value.slice(0, pos);
    } else if (target.isContentEditable) {
      const sel = window.getSelection();
      if (sel && sel.rangeCount) {
        const range = sel.getRangeAt(0);

        // Robust ContentEditable text extraction:
        // Use standard preCaretRange.toString() bounded to the current editable block/container.
        // This traverses all nested inline tags (<span>, <code>, <kbd>, Prism tokens, cledit-sections)
        // accurately without getting trapped in leaf-node sibling boundaries.
        try {
          let container = range.commonAncestorContainer;
          if (container.nodeType === Node.TEXT_NODE) {
            container = container.parentNode;
          }
          // Find the nearest block ancestor or stop at target
          while (
            container &&
            container !== target &&
            !/^(P|DIV|LI|H[1-6]|BLOCKQUOTE|PRE|SECTION|ARTICLE)$/i.test(container.nodeName)
          ) {
            container = container.parentNode;
          }
          const block = container || target;

          const preCaretRange = range.cloneRange();
          preCaretRange.selectNodeContents(block);
          preCaretRange.setEnd(range.startContainer, range.startOffset);
          textBefore = preCaretRange.toString();
        } catch (_) {
          // Fallback if Range API throws on disconnected/pseudo elements:
          let node = range.startContainer;
          let offset = range.startOffset;
          if (node.nodeType === Node.TEXT_NODE) {
            let text = (node.textContent || '').slice(0, offset);
            let prev = node.previousSibling;
            while (prev) {
              text = (prev.textContent || '') + text;
              prev = prev.previousSibling;
            }
            textBefore = text;
          }
        }
      }
    }

    // 1. Backtick and Code Guard:
    // - If preceded by an opening/unclosed backtick ` (odd count or trailing `) -> NEVER auto-capitalize inside code!
    // - If preceded by a closed code token (`...` or `...` [space]) without a sentence delimiter -> NEVER auto-capitalize right after code!
    if (/`/.test(textBefore)) {
      if (/`\s*$/.test(textBefore)) return false;
      const strippedClosed = textBefore.replace(/`[^`\n\r]*`/g, '');
      if (strippedClosed.includes('`')) return false;
      if (/`[^`\n\r]*`\s*$/.test(textBefore)) return false;
    }

    // Developer-Aware Code, Shortcut, Math & Path Guard:
    // 1) If immediately preceded by path slashes, code/symbol tokens, plus sign or '--'
    if (/([\/\\#@\$~+]|\-\-)$/.test(textBefore)) {
      return false;
    }

    // 2) Keyboard shortcuts & hotkey combinations: e.g. Ctrl+Shift+Z, Crtl+Shift+Z, Cmd+Alt+Del, etc.
    // When typed in prose or code without sentence terminators, never trigger capitalization.
    if (/(?:Ctrl|Crtl|Shift|Alt|Cmd|Option|Command|Win|Super)\+[^\s.]+\s*$/i.test(textBefore)) {
      return false;
    }

    // Opening quote allowance: if immediately preceded by an opening quotation mark,
    // evaluate sentence boundary on context before the quote (e.g. '"chào' -> capitalize 'C', nói: "hôm nay -> 'H')
    let context = textBefore;
    const quoteMatch = context.match(/([\x22\x27\u2018\u201C\u00AB\u2039\u201E\u201A]+)$/);
    if (quoteMatch) {
      context = context.slice(0, -quoteMatch[1].length);
      if (/:(\s*)$/.test(context)) return true;
    }

    // If start of input or only whitespace
    if (!context || context.trim().length === 0) return true;

    // If right after newline
    if (/[\n\r]\s*$/.test(context)) return true;

    // If after sentence punctuation (. ! ?) followed by at least one whitespace
    // (a dot immediately followed by non-space is a file extension, dot notation, or IP/number)
    const match = context.match(/([.!?])(\s+)$/);
    if (match) {
      const trimmed = context.slice(0, -match[0].length).trim().toLowerCase();
      const lastWordMatch = trimmed.replace(ZERO_WIDTH_TRAILING_RE, '').match(/([\p{L}\p{M}\p{N}_.]+)$/iu);
      if (lastWordMatch) {
        const lastWord = lastWordMatch[1];
        const ABBRS = new Set([
          'v.v', 'tp', 'ts', 'ths', 'gs', 'mr', 'mrs', 'ms', 'dr', 'e.g', 'i.e', 'etc',
          'bs', 'th', 'vs', 'co', 'ltd', 'inc', 'corp', 'no', 'op', 'cit'
        ]);
        if (ABBRS.has(lastWord)) return false;
      }
      return true;
    }

    return false;
  }

  handleEscapeRevert(target, event) {
    // 0. Check Rescue Undo (if user just activated IME and rescued text)
    if (this._lastRescueState && this._lastRescueState.target === target) {
      const state = this._lastRescueState;
      this._lastRescueState = null;
      event.preventDefault();
      const isNative = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
      if (isNative) {
        this.textReplacer.replaceInNativeInput(target, state.start, state.end, state.rawText);
      } else if (target.isContentEditable) {
        this.textReplacer.replaceInContentEditable(target, state.rescuedText, state.rawText);
      }
      this.hideSuggestions();
      this.showHudToast(`Hoàn tác: ${state.rawText}`, true);
      return true;
    }

    if (this.settings.escRevert === false) return false;

    const isNative = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
    const wordInfo = isNative
      ? this.textReplacer.extractNativeWordBuffer(target)
      : this.textReplacer.extractContentEditableWordBuffer();

    if (wordInfo && wordInfo.word) {
      const currentWord = wordInfo.word;
      const rawBefore = this.avimEngine.currentWordRaw || currentWord;
      const revert = this.avimEngine.revertCurrentWord(wordInfo.word);
      if (revert.reverted) {
        event.preventDefault();
        if (isNative) {
          this.textReplacer.replaceInNativeInput(
            target,
            wordInfo.startIndex,
            wordInfo.endIndex,
            revert.result
          );
        } else {
          this.textReplacer.replaceInContentEditable(
            target,
            wordInfo.word,
            revert.result
          );
        }
        this.hideSuggestions();
        this.showHudToast(`Hoàn tác: ${revert.result}`, true);
        this.recordWordErase(rawBefore, currentWord);
        if (this.settings.debugTypingLog) {
          this.recordTypingLog('escape_revert', this.avimEngine.currentWordRaw || wordInfo.word, wordInfo.word, revert.result);
        }
        return true;
      }
    }
    return false;
  }

  /**
   * Automatic Habit Learning:
   * When a user completely deletes a word that had received Vietnamese diacritics
   * (via Backspacing the whole word, Ctrl+Backspace, or ESC revert) N or more times (configured by eraseHabitThreshold, default 3),
   * automatically learns and adds the word to userDictionary so it won't receive accents next time.
   * Can be toggled on/off via settings.eraseHabitLearning (default: true).
   */
  recordWordErase(rawCandidate, transformedWord) {
    if (this.settings.eraseHabitLearning === false) return false;
    if (!rawCandidate || !transformedWord) return false;
    const cleanTransformed = transformedWord.trim().toLowerCase();
    const hasDiacritics = /[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ]/i.test(cleanTransformed);
    if (!hasDiacritics) return false;

    // Protect valid Vietnamese dictionary words (e.g. "cá", "toán") from being blacklisted
    if (getVietnameseWordSet().has(cleanTransformed)) {
      return false;
    }

    const raw = String(rawCandidate).trim().toLowerCase();
    if (raw.length < 2) return false;
    // Tuyệt đối không học nhầm tổ hợp phím số VNI (vd: da5, toan1, duoc975) vào từ điển loại trừ
    if (/\d/.test(raw)) return false;

    const currentCount = (this.erasedWordHabits.get(raw) || 0) + 1;
    this.erasedWordHabits.set(raw, currentCount);
    if (this.erasedWordHabits.size > 500) {
      const oldestKey = this.erasedWordHabits.keys().next().value;
      this.erasedWordHabits.delete(oldestKey);
    }
    this.saveHabitCountsToStorage();

    const threshold = Math.max(2, parseInt(this.settings.eraseHabitThreshold, 10) || 3);
    if (currentCount >= threshold) {
      if (userDictionary && typeof userDictionary.add === 'function') {
        if (!userDictionary.has(raw)) {
          userDictionary.add(raw);
          this.showHudToast(`Đã tự học từ điển: "${raw}" (không bỏ dấu)`, true);
          return true;
        }
      }
    }
    return false;
  }

  async loadHabitCountsFromStorage() {
    try {
      const storage = (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local)
        ? chrome.storage.local
        : (typeof browser !== 'undefined' && browser.storage && browser.storage.local ? browser.storage.local : null);
      if (storage) {
        const data = await storage.get(['avim_erased_word_habits']);
        if (data && data.avim_erased_word_habits && typeof data.avim_erased_word_habits === 'object') {
          for (const [k, v] of Object.entries(data.avim_erased_word_habits)) {
            if (typeof v === 'number') {
              this.erasedWordHabits.set(k, v);
            }
          }
        }
      }
    } catch {}
  }

  async saveHabitCountsToStorage() {
    try {
      const storage = (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local)
        ? chrome.storage.local
        : (typeof browser !== 'undefined' && browser.storage && browser.storage.local ? browser.storage.local : null);
      if (storage) {
        const obj = {};
        for (const [k, v] of this.erasedWordHabits.entries()) {
          obj[k] = v;
        }
        await storage.set({ avim_erased_word_habits: obj });
      }
    } catch {}
  }

  /**
   * Anonymous Debug Typing Log: records typing sessions where user Backspaced or Escaped
   * suspected diacritic mismatches to identify edge cases without intruding on privacy.
   */
  async recordTypingLog(action, raw, transformed, reverted = '') {
    if (!this.settings?.debugTypingLog) return;
    if (!raw && !transformed) return;

    try {
      const entry = {
        timestamp: new Date().toISOString(),
        action,
        raw: String(raw || ''),
        transformed: String(transformed || ''),
        reverted: String(reverted || ''),
        host: typeof window !== 'undefined' ? (window.location?.hostname || 'unknown') : 'unknown'
      };

      const storage = (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local)
        ? chrome.storage.local
        : (typeof browser !== 'undefined' && browser.storage && browser.storage.local ? browser.storage.local : null);

      if (storage) {
        const data = await storage.get(['openviet_typing_logs']);
        const logs = Array.isArray(data.openviet_typing_logs) ? data.openviet_typing_logs : [];
        logs.push(entry);
        if (logs.length > 100) {
          logs.splice(0, logs.length - 100);
        }
        await storage.set({ openviet_typing_logs: logs });
      }
    } catch {
      // Quiet fail to ensure typing remains fluid
    }
  }

  /**
   * Instant Retro-Rescue Hotkey Handler (Ctrl+Shift+R or Alt+R):
   * When user is typing and realizes they typed in raw Latin (or want to revert a word),
   * instantly converts the word immediately before the caret (or selected text) to accented Vietnamese,
   * or reverts an accented word back to raw keystrokes.
   */
  handleInstantRetroRescue(target, event) {
    event.preventDefault();
    event.stopPropagation();
    if (typeof event.stopImmediatePropagation === 'function') {
      event.stopImmediatePropagation();
    }

    const isNative = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;

    // A. Check if user has highlighted text
    let selectedText = '';
    let selStart = 0;
    let selEnd = 0;
    if (isNative) {
      selStart = target.selectionStart ?? 0;
      selEnd = target.selectionEnd ?? 0;
      if (selStart < selEnd) {
        selectedText = target.value.slice(selStart, selEnd);
      }
    } else if (target.isContentEditable) {
      const sel = window.getSelection();
      if (sel && sel.rangeCount && !sel.isCollapsed) {
        selectedText = sel.toString();
      }
    }

    if (selectedText && selectedText.trim().length > 0) {
      const trimmed = selectedText.trim();
      const hasVnDiacritics = /[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ]/i.test(trimmed);
      let transformed = '';
      if (hasVnDiacritics) {
        // Revert to raw keystrokes
        const revert = this.avimEngine.revertCurrentWord(trimmed);
        transformed = revert.reverted ? revert.result : trimmed;
      } else {
        // Rescue to Vietnamese
        transformed = this.avimEngine.rescueWord(trimmed);
      }

      if (transformed && transformed !== trimmed) {
        const leadingSpace = selectedText.match(/^\s*/)[0];
        const trailingSpace = selectedText.match(/\s*$/)[0];
        const replacement = leadingSpace + transformed + trailingSpace;
        if (isNative) {
          this.textReplacer.replaceInNativeInput(target, selStart, selEnd, replacement);
          target.setSelectionRange(selStart + leadingSpace.length, selStart + leadingSpace.length + transformed.length);
        } else if (target.isContentEditable) {
          this.textReplacer.replaceInContentEditable(target, selectedText, replacement);
        }
        this.showHudToast(`Cứu chữ: ${transformed}`, true);
        return true;
      }
      return false;
    }

    // B. No selection: Target the active word immediately before the caret
    const wordInfo = isNative
      ? this.textReplacer.extractNativeWordBuffer(target)
      : this.textReplacer.extractContentEditableWordBuffer();

    if (wordInfo && wordInfo.word) {
      const currentWord = wordInfo.word;
      const hasVnDiacritics = /[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ]/i.test(currentWord);
      let replacement = '';

      if (hasVnDiacritics) {
        // Revert accented word back to raw keystrokes (e.g. thể -> theer, tiếng -> tieengs)
        const revert = this.avimEngine.revertCurrentWord(currentWord);
        replacement = revert.reverted ? revert.result : currentWord;
      } else {
        // Rescue unaccented raw word to Vietnamese (e.g. theer -> thể, coong -> công, tieengs -> tiếng)
        replacement = this.avimEngine.rescueWord(currentWord);
      }

      if (replacement && replacement !== currentWord) {
        if (isNative) {
          this.textReplacer.replaceInNativeInput(
            target,
            wordInfo.startIndex,
            wordInfo.endIndex,
            replacement
          );
        } else {
          this.textReplacer.replaceInContentEditable(
            target,
            currentWord,
            replacement
          );
        }
        this.hideSuggestions();
        this.showHudToast(`Cứu chữ: ${replacement}`, true);
        return true;
      }
    }

    return false;
  }

  /**
   * Selection Accent Rescue (Ngó Sen / vnchKey innovation):
   * When user selects a word (e.g. 'nhanh', 'hoa', 'tieng') and presses a tone key
   * (e.g. 's', 'f', 'r', 'x', 'j', 'z' or '1'-'5', '0'), modifies the diacritic tone
   * directly on the selection instead of replacing it with raw letter.
   */
  handleSelectionAccentRescue(target, key, event) {
    const isNative = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
    let selectedText = '';
    let start = 0;
    let end = 0;

    if (isNative) {
      start = target.selectionStart ?? 0;
      end = target.selectionEnd ?? 0;
      if (start < end) {
        selectedText = target.value.slice(start, end);
      }
    } else if (target.isContentEditable) {
      const sel = window.getSelection();
      if (sel && sel.rangeCount && !sel.isCollapsed) {
        selectedText = sel.toString();
      }
    }

    if (!selectedText || !/^[\p{L}\p{M}]+$/u.test(selectedText.trim())) {
      return false;
    }

    const trimmed = selectedText.trim();
    const rescued = this.avimEngine.applyAccentToSelection(trimmed, key);
    if (rescued && rescued !== trimmed) {
      event.preventDefault();
      event.stopPropagation();
      if (typeof event.stopImmediatePropagation === 'function') {
        event.stopImmediatePropagation();
      }

      // Preserve any surrounding whitespace from selection
      const leadingSpace = selectedText.match(/^\s*/)[0];
      const trailingSpace = selectedText.match(/\s*$/)[0];
      const replacement = leadingSpace + rescued + trailingSpace;

      if (isNative) {
        this.textReplacer.replaceInNativeInput(target, start, end, replacement);
        // Reselect replaced text for rapid consecutive tone toggling
        target.setSelectionRange(start + leadingSpace.length, start + leadingSpace.length + rescued.length);
      } else if (target.isContentEditable) {
        this.textReplacer.replaceInContentEditable(target, selectedText, replacement);
      }

      this.showHudToast(`Cứu dấu: ${rescued}`, true);
      return true;
    }

    return false;
  }

  /**
   * On-Activation Retroactive Word Rescue (Ngó Sen / vnchKey innovation):
   * When IME is switched from OFF to an active Vietnamese mode (Auto/Telex/VNI),
   * reads the surrounding unaccented text typed immediately before the caret
   * (e.g. 'Chaof banj, tieengs vieetj nef'), converts into accented Vietnamese
   * ('Chào bạn, tiếng việt nè'), and saves undo state for instant ESC revert.
   */
  performOnActivationWordRescue() {
    if (this.settings.wordRescue === false || this.settings.method === IME_METHOD.OFF) {
      return;
    }

    const target = this.domObserver.getActiveElement();
    if (!target || !this.domObserver.isEligibleTarget(target)) {
      return;
    }

    const isNative = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
    let textBeforeCaret = '';
    let startIdx = 0;
    let endIdx = 0;

    if (isNative) {
      endIdx = target.selectionStart ?? target.value.length;
      const val = target.value || '';
      textBeforeCaret = val.slice(0, endIdx);
      // Grab up to the last 150 characters before caret
      const match = textBeforeCaret.match(/([^\n\r]{1,150})$/);
      if (match) {
        textBeforeCaret = match[1];
        startIdx = endIdx - match[1].length;
      }
    } else if (target.isContentEditable) {
      const sel = window.getSelection();
      if (sel && sel.rangeCount) {
        const range = sel.getRangeAt(0);
        let node = range.startContainer;
        let offset = range.startOffset;
        if (node.nodeType === Node.TEXT_NODE) {
          const val = node.textContent || '';
          textBeforeCaret = val.slice(0, offset);
          const match = textBeforeCaret.match(/([^\n\r]{1,150})$/);
          if (match) {
            textBeforeCaret = match[1];
            startIdx = offset - match[1].length;
            endIdx = offset;
          }
        }
      }
    }

    if (!textBeforeCaret || !textBeforeCaret.trim()) {
      return;
    }

    const rescued = this.avimEngine.rescueText(textBeforeCaret);
    if (rescued && rescued !== textBeforeCaret) {
      if (isNative) {
        this.textReplacer.replaceInNativeInput(target, startIdx, endIdx, rescued);
      } else if (target.isContentEditable) {
        this.textReplacer.replaceInContentEditable(target, textBeforeCaret, rescued);
      }

      this._lastRescueState = {
        target,
        start: startIdx,
        end: startIdx + rescued.length,
        rawText: textBeforeCaret,
        rescuedText: rescued
      };

      this.showHudToast(`Đã cứu chữ: ${rescued}`, true);
    }
  }

  handleBackspaceUndo(target, event) {
    if (!this.macroEngine.enabled || !this.macroEngine.autoUndo) return false;

    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
      const pos = target.selectionStart ?? 0;
      const textBefore = target.value.slice(0, pos);
      const undoInfo = this.macroEngine.checkUndo(textBefore);

      if (undoInfo.undo) {
        event.preventDefault();
        const startReplace = pos - undoInfo.removeLength;
        const replacement = undoInfo.step === 1 ? '' : undoInfo.rawTrigger;
        this.textReplacer.replaceInNativeInput(target, startReplace, pos, replacement);
        return true;
      }
    } else if (target.isContentEditable) {
      const sel = window.getSelection();
      if (sel && sel.rangeCount) {
        const range = sel.getRangeAt(0);
        const node = range.startContainer;
        if (node.nodeType === Node.TEXT_NODE) {
          const textBefore = (node.textContent || '').slice(0, range.startOffset);
          const undoInfo = this.macroEngine.checkUndo(textBefore);
          if (undoInfo.undo) {
            event.preventDefault();
            const targetSlice = textBefore.slice(-undoInfo.removeLength);
            const replacement = undoInfo.step === 1 ? '' : undoInfo.rawTrigger;
            this.textReplacer.replaceInContentEditable(target, targetSlice, replacement);
            return true;
          }
        }
      }
    }

    return false;
  }

  /**
   * Adopt preceding word when Backspace erases a space delimiter.
   * e.g.: user types 'toan ' then hits Backspace -> caret is now right after 'toan'.
   * Re-adopting 'toan' allows the very next keystroke (like 's') to immediately modify
   * the word into 'toán' without needing to re-type the whole word.
   */
  adoptWordBeforeBackspace(target, event) {
    let textBefore = '';
    const isNative = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;

    if (isNative) {
      const pos = target.selectionStart ?? 0;
      textBefore = target.value.slice(0, pos);
    } else if (target.isContentEditable) {
      const sel = window.getSelection();
      if (sel && sel.rangeCount) {
        const range = sel.getRangeAt(0);
        const node = range.startContainer;
        if (node.nodeType === Node.TEXT_NODE) {
          textBefore = (node.textContent || '').slice(0, range.startOffset);
        }
      }
    }

    // Check if backspacing exactly one space following a word
    if (textBefore && textBefore.endsWith(' ')) {
      const trimmed = textBefore.slice(0, -1);
      const match = trimmed.replace(ZERO_WIDTH_TRAILING_RE, '').match(/([\p{L}\p{M}]+)$/u);
      if (match) {
        const adopted = match[1];
        this.avimEngine.adoptWordFromRing(adopted);
        this._allowBackspaceBySyllable = false;
        this.lastWordBeforeDelimiter = '';
        this.secondLastWordBeforeDelimiter = '';
      }
    }
  }

  /**
   * Sync AvimEngine word session when the user moves the caret via Arrow keys or mouse click
   * to the end or middle of a word (backed by the 24-word ring).
   */
  syncWordSessionAtCaret(target) {
    if (!target || !this.domObserver.isEligibleTarget(target)) return;
    const isNative = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
    const wordAround = isNative
      ? this.textReplacer.extractNativeWordAroundCaret(target)
      : this.textReplacer.extractContentEditableWordAroundCaret();

    if (wordAround && wordAround.word) {
      this.avimEngine.adoptWordFromRing(wordAround.word);
      this._allowBackspaceBySyllable = false;
    } else {
      this.avimEngine.resetWordSession();
    }
  }

  handleCharacterInput(target, key, event) {
    // Clear stale beforeinput guards for this key from previous keystrokes so rapid
    // repeated keys (e.g. VNI "11", Telex "ss") are not swallowed.
    this._blockedKeys.delete(key);
    this._allowBackspaceBySyllable = true;
    const isNative = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;

    // Read full context before caret for smart contextual guards
    let textBeforeCaret = '';
    if (isNative) {
      const pos = target.selectionStart ?? target.value.length;
      textBeforeCaret = target.value.slice(0, pos);
    } else if (target.isContentEditable) {
      const sel = window.getSelection();
      if (sel && sel.rangeCount) {
        const range = sel.getRangeAt(0);
        let node = range.startContainer;
        let offset = range.startOffset;
        if (node.nodeType === Node.TEXT_NODE) {
          textBeforeCaret = (node.textContent || '').slice(0, offset);
        } else if (node.nodeType === Node.ELEMENT_NODE) {
          let text = '';
          for (let i = 0; i < offset && i < node.childNodes.length; i++) {
            text += node.childNodes[i].textContent || '';
          }
          textBeforeCaret = text;
        }
      }
    }

    const wordInfo = isNative
      ? this.textReplacer.extractNativeWordBuffer(target)
      : this.textReplacer.extractContentEditableWordBuffer();
    const currentWord = wordInfo?.word || '';

    // 0. Developer Cheat Mode Guard (vnchKey cheat.rs):
    // In developer contexts (GitHub, LeetCode, VSCode Web, CodeMirror, Monaco, terminal)
    // or when typing URLs, emails, or code syntax, bypass Vietnamese diacritic transformation.
    const isDevCheat = (typeof window !== 'undefined' && window.location)
      ? isDeveloperCheatContext(window.location.hostname, target)
      : false;

    if (isDevCheat && /^[a-zA-Z0-9_.-]+$/.test(currentWord + key)) {
      // In developer cheat contexts, prevent accidental tone transform on code identifiers
      const candidate = (currentWord + key).toLowerCase();
      const codeKeywords = new Set([
        'user', 'test', 'error', 'filter', 'state', 'props', 'class', 'function',
        'cost', 'fast', 'case', 'core', 'push', 'data', 'text', 'next', 'exit', 'post'
      ]);
      if (codeKeywords.has(candidate)) {
        this.hideSuggestions();
        this.avimEngine.resetWordSession();
        return;
      }
    }

    if (isUrlOrEmailOrCode(textBeforeCaret, currentWord, key)) {
      this.hideSuggestions();
      this.avimEngine.resetWordSession();
      return;
    }

    // 0B. Smart Punctuation Snapping on Macro:
    // When user just expanded a macro (e.g. "vn" -> "Việt Nam "), if next key is a punctuation
    // mark (such as , . ; : ! ? ) ] } >), delete the trailing space and attach punctuation directly.
    if (this.macroEngine.enabled) {
      const snap = this.macroEngine.checkPunctuationSnap(key, textBeforeCaret);
      if (snap.snap) {
        event.preventDefault();
        if (isNative) {
          const pos = target.selectionStart ?? target.value.length;
          // Delete trailing space and insert punctuation directly + space
          const startReplace = pos - snap.deleteLength;
          this.textReplacer.replaceInNativeInput(target, startReplace, pos, snap.snappedChar + ' ');
        } else if (target.isContentEditable) {
          const replaced = snap.replacedChar || ' ';
          const sel = window.getSelection();
          if (sel && sel.rangeCount) {
            this.textReplacer.replaceInContentEditable(target, replaced, snap.snappedChar + ' ');
          }
          // Safety net: some rich editors (Telegram Web, etc.) can swallow a
          // programmatic replacement; never lose the user's punctuation.
          const afterSel = window.getSelection();
          if (afterSel && afterSel.rangeCount) {
            const r = afterSel.getRangeAt(0);
            const n = r.startContainer;
            const off = r.startOffset;
            if (n.nodeType === Node.TEXT_NODE) {
              const ctx = (n.textContent || '').slice(0, off);
              const punct = snap.snappedChar;
              if (!ctx.endsWith(punct + ' ') && !ctx.endsWith(punct + '\u00A0') && ctx.slice(-1) !== punct) {
                try { document.execCommand('insertText', false, punct); } catch {}
              }
            }
          }
        }
        this.avimEngine.resetWordSession();
        return;
      }
    }

    // A. Check Word Delimiter Actions: Auto-Restore English (GoNhanh) & Macro Trigger & Emoji & Gboard Next-Word
    if (isDelimiter(key)) {
      // Recovery for rich editors: if extraction is stale (ASCII or digit-containing) but the last IME
      // transform produced a Vietnamese word, restore the accent before the delimiter.
      if (!isNative && wordInfo && wordInfo.word && this.avimEngine.lastTransformed &&
          /[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ]/i.test(this.avimEngine.lastTransformed)) {
        const extractedBase = wordInfo.word.toLowerCase().replace(/\d+/g, '');
        const strippedLast = this.avimEngine.lastTransformed.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g,'d').replace(/Đ/g,'D').toLowerCase();
        if (extractedBase && (strippedLast === extractedBase || strippedLast.startsWith(extractedBase))) {
          event.preventDefault();
          this.textReplacer.replaceInContentEditable(target, wordInfo.word, this.avimEngine.lastTransformed + key);
          this.hideSuggestions();
          this.avimEngine.resetWordSession();
          return;
        }
      }
      if (wordInfo && wordInfo.word) {
        // Emoji Shorthand Expansion on Delimiter (e.g. ":tim:" or ":tim" + Space -> "❤️ ")
        if (this.settings.emojiShortcuts !== false && currentWord.startsWith(':')) {
          const queryToken = currentWord.endsWith(':') ? currentWord : `${currentWord}:`;
          const emojiRes = checkEmojiShortcut(queryToken);
          if (emojiRes && emojiRes.match && emojiRes.emoji) {
            event.preventDefault();
            const fullReplacement = emojiRes.emoji + (key === ' ' ? ' ' : key);
            if (isNative) {
              this.textReplacer.replaceInNativeInput(
                target,
                wordInfo.startIndex,
                wordInfo.endIndex,
                fullReplacement
              );
            } else {
              this.textReplacer.replaceInContentEditable(
                target,
                currentWord,
                fullReplacement
              );
            }
            this.hideSuggestions();
            this.avimEngine.resetWordSession();
            return;
          }
        }

        // Record bigram & trigram transition & usage for Gboard learning on EVERY website
        if (this.lastWordBeforeDelimiter) {
          autoCompleteEngine.recordWordTransition(this.lastWordBeforeDelimiter, currentWord, this.secondLastWordBeforeDelimiter);
        }
        autoCompleteEngine.recordWordUsage(currentWord);
        this.secondLastWordBeforeDelimiter = this.lastWordBeforeDelimiter;
        this.lastWordBeforeDelimiter = currentWord;

        // Next-Word Prediction:
        // Do NOT predict next-word if:
        // 1. Delimiter is a sentence terminator (. ? !)
        // 2. Typing space immediately after a sentence terminator (. ? !)
        const isSentenceTerminator = ['.', '?', '!', '\n', '\r'].includes(key);
        const isAfterSentenceEnd = isSentenceTerminator || (textBeforeCaret && /[.!?]\s*$/.test(textBeforeCaret));

        if (isAfterSentenceEnd) {
          this.hideSuggestions();
          this.lastWordBeforeDelimiter = '';
          this.secondLastWordBeforeDelimiter = '';
        } else if (this.settings.nextWordEnabled !== false) {
          setTimeout(() => {
            const nextList = autoCompleteEngine.getNextWordSuggestions(currentWord, 4, this.secondLastWordBeforeDelimiter);
            if (nextList && nextList.length > 0) {
              this.showSuggestions(target, nextList, 'nextword');
            } else {
              this.hideSuggestions();
            }
          }, 150);
        }

        // Record into 24-word ring before checkAutoRestore resets the session
        this.avimEngine.recordCommittedWord(currentWord, this.avimEngine.currentWordRaw);

        // 0. Bảo vệ lệnh slash & đường dẫn Unix (/compact, /aws, /os...)
        if (isLeadingSlashCommandToken(textBeforeCaret, currentWord)) {
          const rawCmd = reverseVietnameseWord(currentWord) || this.avimEngine.currentWordRaw || currentWord;
          if (rawCmd !== currentWord) {
            event.preventDefault();
            if (isNative) {
              this.textReplacer.replaceInNativeInput(target, wordInfo.startIndex, wordInfo.endIndex, rawCmd + key);
            } else {
              this.textReplacer.replaceInContentEditable(target, currentWord, rawCmd + key);
            }
            this.avimEngine.resetWordSession();
            return;
          }
        }

        // 1. Auto-Restore English Words (GoNhanh) on space / delimiter (e.g. 'têt' -> 'text', 'úẻ' -> 'user', 'púh' -> 'push')
        if (this.settings.autoRestoreEnglish !== false) {
          const restore = this.avimEngine.checkAutoRestore(currentWord);
          if (key === ' ') {
            const finalWord = restore?.restore ? restore.result : currentWord;
            const retro = this.avimEngine.retroRestoreEnglishAnchors(textBeforeCaret, finalWord.toLowerCase());
            if (retro) {
              event.preventDefault();
              const oldBlock = retro.oldPhrase + currentWord;
              const newBlock = retro.newPhrase + finalWord + key;
              if (isNative) {
                const startBlock = wordInfo.endIndex - oldBlock.length;
                if (startBlock >= 0) {
                  this.textReplacer.replaceInNativeInput(target, startBlock, wordInfo.endIndex, newBlock);
                }
              } else {
                this.textReplacer.replaceInContentEditable(target, oldBlock, newBlock);
              }
              this.avimEngine.resetWordSession();
              return;
            }
          }
          if (restore.restore) {
            event.preventDefault();
            const fullReplacement = restore.result + key;
            if (isNative) {
              this.textReplacer.replaceInNativeInput(
                target,
                wordInfo.startIndex,
                wordInfo.endIndex,
                fullReplacement
              );
            } else {
              this.textReplacer.replaceInContentEditable(
                target,
                currentWord,
                fullReplacement
              );
            }
            this.avimEngine.resetWordSession();
            return;
          }
        }

        // 1B. Auto-Capitalize Proper Nouns (vnchKey)
        if (
          this.settings.autoCapitalizeProperNouns === true &&
          Array.isArray(this.settings.properNounsList) &&
          this.settings.properNounsList.length > 0
        ) {
          const lowerWord = currentWord.toLowerCase();
          const matched = this.settings.properNounsList.some((noun) => noun.toLowerCase() === lowerWord);
          if (matched) {
            const capitalized = currentWord.charAt(0).toUpperCase() + currentWord.slice(1);
            if (capitalized !== currentWord) {
              event.preventDefault();
              const suffix = (
                this.settings.autoSpaceAfterPunctuation === true &&
                ['.', '?', '!'].includes(key) &&
                !this._inInlineCode &&
                !this._inFencedCode
              ) ? (key + ' ') : key;
              const fullReplacement = capitalized + suffix;
              if (isNative) {
                this.textReplacer.replaceInNativeInput(target, wordInfo.startIndex, wordInfo.endIndex, fullReplacement);
              } else {
                this.textReplacer.replaceInContentEditable(target, currentWord, fullReplacement);
              }
              this.hideSuggestions();
              this.avimEngine.resetWordSession();
              return;
            }
          }
        }

        // 2. Check Macro Expansion (skip if adjacent to technical delimiters like / \ @ ( = & or preceded by . / \ @ : ( = & ?)
        const suppressTechnical = shouldSuppressMacroInTechnicalContext(textBeforeCaret, key);
        if (this.macroEngine.enabled && !suppressTechnical) {
          let expansion = this.macroEngine.checkExpansion(currentWord, key, { suppressTechnical });
          if (!expansion.match && !expansion.suppressed && this.avimEngine.currentWordRaw && this.avimEngine.currentWordRaw !== currentWord) {
            expansion = this.macroEngine.checkExpansion(this.avimEngine.currentWordRaw, key, { suppressTechnical });
          }
          if (expansion.match) {
            event.preventDefault();

            if (expansion.requiresClipboard) {
              this.avimEngine.resetWordSession();
              this._expandClipboardMacro(target, isNative, wordInfo, currentWord, expansion, key);
              return;
            }

            const fullReplacement = expansion.expandedText + key;

            if (isNative) {
              this.textReplacer.replaceInNativeInput(
                target,
                wordInfo.startIndex,
                wordInfo.endIndex,
                fullReplacement
              );
            } else {
              this.textReplacer.replaceInContentEditable(
                target,
                currentWord,
                fullReplacement
              );
            }
            this.avimEngine.resetWordSession();
            return;
          } else if (expansion.suppressed) {
            // User previously undid this macro (e.g. 'vn' <- 'Việt Nam ' via Backspace)
            // Allow the delimiter (space) to pass through naturally without expanding!
            this.avimEngine.resetWordSession();
            return;
          }
        }
      }

      // Auto-Space After Punctuation (vnchKey): insert space after . ? ! when preceded by a letter
      if (
        this.settings.autoSpaceAfterPunctuation === true &&
        ['.', '?', '!'].includes(key) &&
        !this._inInlineCode &&
        !this._inFencedCode &&
        textBeforeCaret.length > 0 &&
        /[\p{L}\p{M}]/u.test(textBeforeCaret.replace(ZERO_WIDTH_TRAILING_RE, '').slice(-1))
      ) {
        event.preventDefault();
        if (isNative) {
          const pos = target.selectionStart ?? target.value.length;
          this.textReplacer.replaceInNativeInput(target, pos, pos, key + ' ');
        } else {
          this.textReplacer.replaceInContentEditable(target, '', key + ' ');
        }
        this.hideSuggestions();
        this.avimEngine.resetWordSession();
        return;
      }

      this.macroEngine.clearUndo();
      this.avimEngine.resetWordSession();
      return;
    }

    // A2. Closing colon emoji trigger (e.g. user finishes typing ":tim" with ":")
    if (this.settings.emojiShortcuts !== false && key === ':') {
      let textBefore = '';
      if (isNative) {
        const pos = target.selectionStart ?? target.value.length;
        textBefore = target.value.slice(0, pos);
      } else if (target.isContentEditable) {
        const sel = window.getSelection();
        if (sel && sel.rangeCount) {
          const range = sel.getRangeAt(0);
          const node = range.startContainer;
          if (node.nodeType === Node.TEXT_NODE) {
            textBefore = (node.textContent || '').slice(0, range.startOffset);
          }
        }
      }
      const match = textBefore.match(/(:[a-zA-Z0-9_+-]+)$/);
      if (match) {
        const queryWithColon = match[1] + ':';
        const emojiRes = checkEmojiShortcut(queryWithColon);
        if (emojiRes && emojiRes.match && emojiRes.emoji) {
          const emoji = emojiRes.emoji;
          event.preventDefault();
          const matchStart = isNative
            ? (target.selectionStart ?? target.value.length) - match[1].length
            : 0;
          if (isNative) {
            this.textReplacer.replaceInNativeInput(
              target,
              matchStart,
              target.selectionStart ?? target.value.length,
              emoji + ' '
            );
          } else {
            this.textReplacer.replaceInContentEditable(
              target,
              match[1],
              emoji + ' '
            );
          }
          this.hideSuggestions();
          this.avimEngine.resetWordSession();
          return;
        }
      }
    }

    // A3. Auto-Capitalization at beginning of sentence (. ! ? followed by space or line start)
    // Only active when IME is enabled (method !== IME_METHOD.OFF)
    if (this.settings.method !== IME_METHOD.OFF && this.settings.autoCapitalize === true && key.length === 1 && key >= 'a' && key <= 'z') {
      if (this.shouldAutoCapitalize(target)) {
        const upperChar = key.toUpperCase();
        this._blockedKeys.set(key, Date.now());
        event.preventDefault();
        event.stopPropagation();
        if (typeof event.stopImmediatePropagation === 'function') {
          event.stopImmediatePropagation();
        }
        if (isNative) {
          const pos = target.selectionStart ?? target.value.length;
          this.textReplacer.replaceInNativeInput(target, pos, pos, upperChar);
        } else {
          this.textReplacer.replaceInContentEditable(target, '', upperChar);
        }
        this.avimEngine.trackRawKey(upperChar);
        if (this.settings.autoCompleteEnabled !== false) {
          clearTimeout(this._acTimer);
          this._acTimer = setTimeout(() => {
            const wInfo = isNative
              ? this.textReplacer.extractNativeWordBuffer(target)
              : this.textReplacer.extractContentEditableWordBuffer();
            if (wInfo && wInfo.word && wInfo.word.length >= 1) {
              const list = autoCompleteEngine.getSuggestions(wInfo.word, 4);
              if (list && list.length > 0) {
                this.showSuggestions(target, list, 'autocomplete', wInfo.word);
              } else {
                this.hideSuggestions();
              }
            }
        }, 150);
        }
        return;
      }
    }

    // B. Vietnamese IME Transformation
    if (this.settings.method !== IME_METHOD.OFF) {
      // Check mid-word caret editing first (arrow/click navigation into the middle of a word)
      const wordAround = isNative
        ? this.textReplacer.extractNativeWordAroundCaret(target)
        : this.textReplacer.extractContentEditableWordAroundCaret();

      if (wordAround && wordAround.word && wordAround.afterCaret && wordAround.afterCaret.length > 0) {
        this.avimEngine.trackRawKey(key);
        const midResult = this.avimEngine.processKey(wordAround.word, key);
        if (midResult.transformed) {
          this._blockedKeys.set(key, Date.now());
          event.preventDefault();
          event.stopPropagation();
          if (typeof event.stopImmediatePropagation === 'function') {
            event.stopImmediatePropagation();
          }
          if (isNative) {
            this.textReplacer.replaceInNativeInput(
              target,
              wordAround.startIndex,
              wordAround.endIndex,
              midResult.result
            );
          } else if (wordAround.textNode) {
            this.textReplacer.replaceContentEditableRange(
              target,
              wordAround.textNode,
              wordAround.startIndex,
              wordAround.endIndex,
              midResult.result
            );
          } else {
            this.textReplacer.replaceInContentEditable(target, wordAround.word, midResult.result);
          }
          this.avimEngine.recordCommittedWord(midResult.result, this.avimEngine.currentWordRaw);
          return;
        }
      }

      const wordInfo = isNative
        ? this.textReplacer.extractNativeWordBuffer(target)
        : this.textReplacer.extractContentEditableWordBuffer();

      if (wordInfo) {
        let currentWord = wordInfo.word || '';
        // Rich editor recovery: if extraction returned a stale/ASCII prefix but the last IME
        // transform produced a longer Vietnamese word, prefer the transformed word.
        if (!isNative && currentWord && this.avimEngine.lastTransformed &&
            /[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ]/i.test(this.avimEngine.lastTransformed)) {
          const strippedLast = this.avimEngine.lastTransformed.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g,'d').replace(/Đ/g,'D').toLowerCase();
          const extractedBase = currentWord.toLowerCase().replace(/\d+/g, '');
          if (strippedLast === extractedBase || strippedLast.startsWith(extractedBase)) {
            currentWord = this.avimEngine.lastTransformed;
          }
        }
        this.avimEngine.trackRawKey(key);
        const result = this.avimEngine.processKey(currentWord, key);
          if (!result.transformed) {
          this.avimEngine.lastTransformed = result.result;
        }

        if (result.transformed) {
          this._blockedKeys.set(key, Date.now());

          // Immediately prevent default and stop immediate propagation to prevent race conditions with frameworks (React/Vue/TipTap)
          event.preventDefault();
          event.stopPropagation();
          if (typeof event.stopImmediatePropagation === 'function') {
            event.stopImmediatePropagation();
          }

          if (isNative) {
            this.textReplacer.replaceInNativeInput(
              target,
              wordInfo.startIndex,
              wordInfo.endIndex,
              result.result
            );
          } else {
            this.textReplacer.replaceInContentEditable(
              target,
              currentWord,
              result.result
            );
          }
        }
      }
    }

    // C. Trigger Auto-complete suggestions for in-progress word (e.g. typing 'ngh', 'nghiên', ':ti')
    if (this.settings.autoCompleteEnabled !== false) {
      clearTimeout(this._acTimer);
      this._acTimer = setTimeout(() => {
        const wInfo = isNative
          ? this.textReplacer.extractNativeWordBuffer(target)
          : this.textReplacer.extractContentEditableWordBuffer();

        if (wInfo && wInfo.word && wInfo.word.length >= 1) {
          const list = autoCompleteEngine.getSuggestions(wInfo.word, 4);
          if (list && list.length > 0) {
            this.showSuggestions(target, list, 'autocomplete', wInfo.word);
          } else {
            this.hideSuggestions();
          }
        } else {
          this.hideSuggestions();
        }
      }, 150);
    }
  }

  matchesShortcut(event, shortcutStr) {
    if (!shortcutStr || typeof shortcutStr !== 'string') return false;
    const parts = shortcutStr.split('+').map(p => p.trim().toLowerCase()).filter(Boolean);
    if (parts.length === 0) return false;

    const mainKey = parts[parts.length - 1];
    const reqCtrl = parts.includes('ctrl') || parts.includes('control');
    const reqAlt = parts.includes('alt') || parts.includes('option');
    const reqShift = parts.includes('shift');
    const reqMeta = parts.includes('meta') || parts.includes('cmd') || parts.includes('command') || parts.includes('super');

    if (Boolean(event.ctrlKey) !== reqCtrl) return false;
    if (Boolean(event.altKey) !== reqAlt) return false;
    if (Boolean(event.shiftKey) !== reqShift) return false;
    if (Boolean(event.metaKey) !== reqMeta) return false;

    const eventKey = (event.key || '').toLowerCase();
    const eventCode = (event.code || '').toLowerCase();
    return eventKey === mainKey || eventCode === `key${mainKey}` || eventCode === `digit${mainKey}`;
  }

  toggleMethod() {
    const isCurrentlyOff = this.settings.method === IME_METHOD.OFF;
    if (isCurrentlyOff) {
      // Restore previous method (default to AUTO)
      this.settings.method = this.previousMethod || IME_METHOD.AUTO;
    } else {
      this.previousMethod = this.settings.method;
      this.settings.method = IME_METHOD.OFF;
    }

    // Save per-domain memory if enabled
    if (this.settings.perDomainMemory !== false && typeof window !== 'undefined' && window.location) {
      const hostname = window.location.hostname.toLowerCase();
      if (hostname) {
        if (!this.settings.domainMethods) {
          this.settings.domainMethods = {};
        }
        this.settings.domainMethods[hostname] = this.settings.method;
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.sync) {
          chrome.storage.sync.set({ avim_domain_methods: this.settings.domainMethods }).catch(() => {});
        }
      }
    }

    this.applySettings();

    // Persist to sync storage if available
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.sync) {
      chrome.storage.sync.set({ avim_settings: this.settings }).catch(() => {});
    }

    // Show floating HUD notification
    const methodName = this.settings.method === IME_METHOD.VNI
      ? 'VNI'
      : this.settings.method === IME_METHOD.TELEX
        ? 'Telex'
        : this.settings.method === IME_METHOD.AUTO
          ? 'Tự động'
          : 'TẮT';

    const text = this.settings.method !== IME_METHOD.OFF
      ? `AVIM: BẬT (${methodName})`
      : 'AVIM: TẮT (Tiếng Anh)';

    this.showHudToast(text, this.settings.method !== IME_METHOD.OFF);

    // On-Activation Word Rescue (Ngó Sen style):
    // When turning ON from OFF, automatically rescue raw keystrokes typed prior to activation
    if (isCurrentlyOff && this.settings.method !== IME_METHOD.OFF) {
      this.performOnActivationWordRescue();
    }
  }

  showHudToast(text, isOn) {
    let toast = document.getElementById('__avim_hud_toast__');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = '__avim_hud_toast__';
      Object.assign(toast.style, {
        position: 'fixed',
        bottom: '24px',
        right: '24px',
        zIndex: '2147483647',
        padding: '8px 14px',
        borderRadius: '8px',
        fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
        fontSize: '13px',
        fontWeight: '600',
        lineHeight: '1.4',
        boxShadow: '0 10px 25px -5px rgba(0, 0, 0, 0.4), 0 0 0 1px rgba(255, 255, 255, 0.1)',
        transition: 'opacity 0.2s ease, transform 0.2s ease',
        pointerEvents: 'none',
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        color: '#ffffff'
      });
      document.documentElement.appendChild(toast);
    }

    if (isOn) {
      toast.style.backgroundColor = '#047857'; // emerald 700
      toast.style.border = '1px solid #10b981';
    } else {
      toast.style.backgroundColor = '#1e293b'; // slate 800
      toast.style.border = '1px solid #475569';
    }

    toast.textContent = '';
    const dot = document.createElement('span');
    Object.assign(dot.style, {
      display: 'inline-block',
      width: '8px',
      height: '8px',
      borderRadius: '50%',
      backgroundColor: isOn ? '#34d399' : '#94a3b8',
      boxShadow: isOn ? '0 0 6px #34d399' : 'none'
    });
    const label = document.createElement('span');
    label.textContent = text;
    toast.appendChild(dot);
    toast.appendChild(label);

    toast.style.opacity = '1';
    toast.style.transform = 'translateY(0)';

    clearTimeout(this._hudTimeout);
    this._hudTimeout = setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transform = 'translateY(6px)';
    }, 1500);
  }

  async _expandClipboardMacro(target, isNative, wordInfo, currentWord, expansion, key) {
    let clipboardText = '';
    try {
      if (navigator?.clipboard?.readText) {
        clipboardText = await navigator.clipboard.readText();
      }
    } catch {
      clipboardText = '';
    }

    const expandedText = this.macroEngine.finalizeClipboardExpansion(expansion, clipboardText);
    const fullReplacement = expandedText + key;

    if (isNative) {
      this.textReplacer.replaceInNativeInput(
        target,
        wordInfo.startIndex,
        wordInfo.endIndex,
        fullReplacement
      );
    } else {
      this.textReplacer.replaceInContentEditable(
        target,
        currentWord,
        fullReplacement
      );
    }
  }
}

// Instantiate content script when running in browser extension context
if (typeof window !== 'undefined') {
  window.__AVIM_XKEY__ = new AvimContentScript();
}

export { AvimContentScript };
