# Changelog

All notable changes to OpenViet IME will be documented in this file.

## [1.4.9] - 2026-12-15

### Added
- **Extended Initial Consonants Toggle (`extendedInitialConsonants`)**: Separated `dz`, `f`, `w`, `j`, `z` into an optional extended onset group (`EXTENDED_ONSETS`) in `syllable-parser.js` / `avim.js` (default: `false`), with a toggle in Options UI (`options.html` / `options.js`).

## [1.4.8] - 2026-12-14

### Fixed
- **Arrow-Key Caret Sync (`src/content/content.js`)**: Fixed a potential `ReferenceError: Cannot access 'target' before initialization` in `handleKeyDown` when pressing arrow/navigation keys (`ArrowLeft`, `ArrowRight`, `ArrowUp`, `ArrowDown`, `Home`, `End`) by resolving `this.domObserver.getActiveElement()` inside the deferred `setTimeout` callback.
- **Terminology & Build Docs Consistency**:
  - Removed stale `web-ext-artifacts/AMO_SUBMISSION_v1.4.5.md` reference from `scripts/check-terminology.mjs`.
  - Updated `BUILD.md` test expectations to `v1.4.8` (105 tests, 105 passed).
  - Standardized terminology (`chánh tả`) in `test/mixed-corpus.test.js`.

## [1.4.7] - 2026-12-01

### Added
- **Smart Bilingual Context (`retroRestoreEnglishAnchors` + `VIETNAMESE_LOANWORDS`)**: Retroactively restores up to 3 preceding English anchor words when a confirmed English word follows (e.g., `thí í a test` → `this is a test`), while keeping Vietnamese-embedded tech loanwords (`file`, `server`, `deploy`, `bug`, `fix`...) from triggering false English restoration.
- **Technical Macro Suppression (`shouldSuppressMacroInTechnicalContext`)**: Prevents macro expansion inside URLs, emails, file paths, digits, and function calls (e.g., `google.com.vn`, `https://vn/dc`, `user@vn.com`, `dc()`, `vn[0]`).
- **Leading Slash Command & Unix Path Guard (`isLeadingSlashCommandToken`)**: Protects single-level slash commands and Unix directories (`/compact`, `/aws`, `/os`, `/usr`, `/if`, `/as`, `/test`...) from accidental Vietnamese diacritics.
- **Expressive Elongated Vowel Preservation (`isValidElongatedVietnameseWord`)**: Preserves expressive exclamations like `ừaaa`, `ờaaa`, `trờiiii`, `mưaaaa`, `nhéeee` without shifting tones or turning trailing `aa` into `â`.
- **Semantic `w` Saturation on Completed `ươ` Syllables**: Typing an extra `w` after a completed horned+coda+tone syllable (e.g., `dduowcjw` → `đượcw`) appends literal `w` instead of breaking `ươ` back to `uo`.
- **24-Word Ring & Cursor-Navigation Tone Editing**: Maintains a 24-word ring buffer in `AvimEngine` and syncs on arrow keys / mouse clicks so users can navigate back to the end or middle of a recent word to edit tones/modifiers in place.
- **Full Dictionary Syllable Audit (`test/syllable-audit.test.js`)**: Automated round-trip audit across all ~6,945 syllables in `vietnamese-words.js` (Telex, VNI, ALL-CAPS, and step-by-step backspace) bringing total unit tests to 105.

## [1.4.6] - 2026-11-30

### Added
- **Punctuation-Aware Macro Expansion**: Macro keys expand naturally when immediately followed by sentence punctuation (`?`, `.`, `!`, `,`, `;`, `:`, `)`, `]`), e.g., `ko?` → `không?`.

## [1.4.5] - 2026-11-23

### Added
- `docs/VIETNAMESE_PHONOLOGY.md`: 1,290-line Vietnamese phonology reference (inventory, valid vowel/consonant combinations, tone placement old vs new, every sequence excluded from diacritics, annotated guides to the four core PDFs, the expanded local reference catalogue and verified online linguistics/Unicode sources).
- `docs/REFERENCE_HANDBOOK.md`: 1,507-line quick-reference handbook (cheat sheets, 50-case troubleshooting cookbook, absolute-beginner guide, 7-day study plan, diagnostic decision trees, verified MDN/AMO/Playwright sources and release playbook), plus `npm run check:terms` to keep terminology consistent.

### Changed
- Pinned `web-ext` in `devDependencies`, committed `package-lock.json`, and switched build docs to `npm ci` for reproducible AMO reviewer builds.
- Popup now imports the shared `DEFAULT_SETTINGS` instead of keeping a divergent local copy; added a parity test against the service-worker defaults.
- Converted `test/ime-edge-cases.test.mjs` from Vitest to `node:test` and wired it into `npm test` (98 tests total); removed the unused `vitest` dependency/script.
- Clarified the Playwright E2E guide and documented the corrected headful/headless baselines.
- Rewrote `docs/ARCHITECTURE.md` as a beginner-friendly guide with a glossary, a one-keystroke walkthrough, the browser challenges and the current three-layer architecture.
- Unified `Tiếng Việt` / `chánh tả` / `gởi` terminology across docs, popup and Options UI (dictionary suggestions intentionally keep both historical spellings of `gởi`).

### Fixed
- Treat `…` (dấu chấm lửng) and `–` (dấu ngang) as word delimiters, so auto-restore commits on `toán…` / `toán–` just like on `toán `. Source: the newly added local punctuation guides in `docs/references/`.
- Ignore `keydown` and `beforeinput` while an OS/browser IME is composing (`event.isComposing || event.keyCode === 229`), clear blocked-key guards on `compositionstart`, and reset the Telex word session so Pinyin/Kana text cannot reactivate a stale buffer. Plain Telex typing is unchanged.
- Fixed the 12 false rich-editor E2E failures: headful runs now serve the testbed from a real `http://openviet.test` origin and load a temporary Chromium-compatible manifest instead of `about:blank` + the Firefox manifest.
- Added a `toans -> toán` canary to both Playwright suites so a dead content script can no longer produce false passes on English trap words. `npm run test:e2e` is now 11/11 + 24/24 in both modes.

## [1.4.4] - 2026-11-23

### Added
- Optional vnchKey features: `autoSpaceAfterPunctuation`, `autoCapitalizeProperNouns` and `backspaceBySyllable` (all off by default).
- User-facing `wToUEnabled` switch in popup and Options: ON keeps Non-Start Telex (`thw -> thư`, `uow -> ươ`, but initial `web`, `wifi`, `wife`, `world`, `ward` stay Latin); OFF keeps every `w` literal (`sway` stays `sway`).
- `sway` and `manjaro` added to the default English trap dictionary so they auto-restore on delimiter.
- Regression suites for Telex `w` opt-out, NFD/zero-width word boundaries and auto-restore hot paths.

### Changed
- Autocomplete indexes are built lazily and bucketed by unaccented first character; learned scores are computed only for words that actually match the prefix.
- Background defaults now include `typeW2U`, `wToUEnabled` and `smartHorn` to avoid schema drift between popup, options and content script.
- Removed "Sentence Momentum & Math Context" tracking to keep auto-restore conservative and IME stability maximal.
- `spellCheck` and `autoCapitalize` now default to `false`; `backspaceBySyllable` is scoped to the current typed word.
- Build documentation now uses the canonical `npm run build:firefox` command.

### Fixed
- Full Telex `w` opt-out: turning the switch off no longer rewrites `sway` to `sưay`.
- Word boundaries now keep NFD combining marks and ignore editor-injected zero-width markers in rich editors.
- Auto-restore delimiter recovery uses the last IME transform when rich-editor extraction goes stale.
- Fixed a `ReferenceError` in the auto-restore reverse fallback and reset the word session when auto-restore is disabled.
- The lazy suggestion host is no longer mounted when the suggestion style is `off`.
- `sway` and `manjaro` now auto-restore to English instead of `sưay` / `mẩno`.

## [1.4.3] - 2026-11-21

### Added
- Regression tests for VNI tone removal, macro variables, URL/code guards, macro/autocomplete edge cases, and Telex `w` revert.
- Lazy-loaded suggestion host and deferred autocomplete model loading to reduce per-page overhead.

### Changed
- Autosuggest and next-word prediction are debounced (150ms) to avoid typing lag.
- Generated artifacts (`manifest.json`, `*.bundle.js`) are now gitignored.

### Fixed
- Fixed characters/diacritics being swallowed when typing quickly in rich text editors (Telegram, StackEdit, ProseMirror/TipTap).
- Fixed stale beforeinput guards blocking repeated keys (VNI digits, Telex tone keys).
- Fixed stale contenteditable word extraction corrupting the previous word.
- Restored Firefox `browser_specific_settings` in `manifest.json` after accidental overwrite.

## [1.4.2] - 2026-11-20

### Changed
- Disabled auto-complete, next-word prediction, and suggestion ribbon by default (`autoCompleteEnabled`, `nextWordEnabled`, `suggestionStyle: 'off'`).
- Defaulted `markdownCodeLock` to `false`.

### Fixed
- Fixed Escape leaking to web apps when exiting backtick code mode.
- Fixed NFD offset delta in contenteditable replacement.
- Fixed VNI `đ` regression and duplicate beforeinput handling.

## [1.4.1] - 2026-11-19

### Fixed
- Fixed a `ReferenceError` in `content.js` (`Backtick FSM` reading `key` before `const key = event.key` initialization) that blocked Vietnamese typing in v1.4.0.
- Added `nghía` to the Vietnamese dictionary (`src/engine/vietnamese-words.js`).

## [1.4.0] - 2026-11-19

### Added
- **Backtick FSM for Markdown & Code**: Automatically bypasses IME and macro expansion inside inline code (`` `...` ``) and fenced code blocks (```` ```...``` ````).
- **Sentence Momentum & Math Context**: Tracks `inEnglishContext` and `mathContextWordsRemaining` in `AvimEngine` to preserve English/math phrases (`the tree`, `sin and cos`, `he must see this room`).
- **Technical Delimiter & Path Protection**: Protects slash commands (`/compact`, `/aws`), module prefixes (`os.path`, `sys.argv`), blocks macro expansion next to technical delimiters (`./\@:()[]=&?`), and adds common Telex trap words (`cocoa`, `momo`, `mono`, `awkward`, `software`, `password`, etc.).
- **Acronym Bypass & Context-Aware Collision Resolution**: Protects 2–5 letter ALL-CAPS acronyms (`IOS`, `VPS`, `FPS`, `AWS`) and short English words (`is`, `as`, `this`, `has`, `see`) when following an English word (`prevWordWasEnglish`).
- **New Dynamic Macro Variables**: Added `$ISO_DATE` (`YYYY-MM-DD`) and `$WEEKDAY` (Vietnamese weekday name) in `MacroEngine`.
- **Live Inspector**: Added `AvimEngine.prototype.inspectState()` for debugging engine state.

## [1.3.0] - 2026-11-18

### Added
- **Dynamic `$CLIPBOARD` Macro Variable**: Expand macros with live clipboard text (e.g. `+cb` -> `$CLIPBOARD`) while preserving original casing.
- **Quick Case Cycling (`Ctrl + Shift + U`)**: Cycle the active word between `lowercase`, `UPPERCASE`, and `Title Case` in `<input>`, `<textarea>`, and `contenteditable` editors.
- **New Macro Presets**: Added one-click **Dev & Git** (`DEV_GIT_MACROS`) and **Math & Science** (`MATH_SCIENCE_MACROS`) macro presets in Options.
- **Technical Token Protection**: Automatically protects CSS units (`10px`, `2rem`, `50vh`, `100ms`) and short Git commit hashes from accidental Vietnamese diacritics.

### Fixed
- Prevented `eraseHabitLearning` from blacklisting valid Vietnamese dictionary words (e.g. `cá`, `toán`) when erased.
- Added a 500-entry FIFO cap to `erasedWordHabits` to prevent unbounded memory growth in long-lived tabs.
- Fixed `UserDictionary.importText` to properly register imported words in `customWords` and refresh the autocomplete index.
- Synced `avim_domain_methods` updates across open tabs via `storage.onChanged` in the service worker.
- Fixed `adoptWordBeforeBackspace` raw key reconstruction and Options tone style fallback (`classic`).
- Updated `scripts/set-version.js` to automatically sync version numbers in `README.md`, `README.vi.md`, and `src/popup/popup.html`.
