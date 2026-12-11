/**
 * Thymer Word Count Plugin
 *
 * Displays real-time word and character counts for the active note (and current text
 * selection) in the bottom status bar. Inspired by Obsidian's Better Word Count.
 *
 * - Multilingual word counting (Latin, accented scripts, Cyrillic, Greek,
 *   Arabic, Hebrew, Korean Hangul, Chinese Hanzi, Japanese Hiragana/Katakana/Kanji)
 * - Real-time per-character updates (0ms synchronous DOM mutation overlay + 8ms
 *   optimistic keystroke fallback), seamlessly reconciling with Thymer's
 *   authoritative incremental line-item events
 * - Live text selection counting inside the active note panel
 * - Clickable status bar menu to switch display modes, toggle options, and view
 *   detailed note statistics (words, characters, sentences, lines, reading time, pages)
 */

const DEFAULT_SETTINGS = Object.freeze({
	displayMode: 'words_chars',
	countSelection: true,
	excludeSpaces: false,
	includeTitle: false,
	includeCodeBlocks: true,
	hideWhenNoNote: false,
	wordsPerMinute: 225,
	wordsPerPage: 300,
	numberLocale: ''
});

const DISPLAY_MODES = Object.freeze([
	{ id: 'words_chars', label: 'Words & Characters' },
	{ id: 'compact', label: 'Compact (w · c)' },
	{ id: 'words_only', label: 'Words Only' },
	{ id: 'chars_only', label: 'Characters Only' },
	{ id: 'reading_time', label: 'Words, Characters & Reading Time' },
	{ id: 'detailed', label: 'Detailed (Words, Chars, Sentences, Lines)' }
]);

// Non-text or structural line item types excluded from line/word counts.
// "ref" pointers are skipped because their targets are expanded into the document tree.
const SKIP_LINE_TYPES = new Set([
	'ref',
	'image',
	'file',
	'artifact',
	'media',
	'query',
	'table',
	'table-row'
]);

// Chinese Hanzi, Japanese Hiragana/Katakana/Kanji, and Halfwidth Katakana.
// Each character in these scripts counts as one word (Korean Hangul is space-delimited).
const CJK_CHAR_CLASS =
	'[\\u3041-\\u3096\\u309D-\\u309F\\u30A1-\\u30FA\\u30FC-\\u30FF\\u3400-\\u4DBF\\u4E00-\\u9FFF\\uF900-\\uFAFF\\uFF66-\\uFF9F]';

const CJK_SINGLE_REGEX = new RegExp(`^${CJK_CHAR_CLASS}$`);
const NON_CJK_WORD_CHAR = `(?:(?!${CJK_CHAR_CLASS})[\\p{L}\\p{N}])`;

const WORD_REGEX = new RegExp(
	[
		CJK_CHAR_CLASS,
		'\\p{Nd}+(?:[.,]\\p{Nd}+)+',
		`${NON_CJK_WORD_CHAR}+(?:['’\\-]${NON_CJK_WORD_CHAR}+)*`
	].join('|'),
	'gu'
);

const HAS_ALNUM_REGEX = /[\p{L}\p{N}]/u;
const SENTENCE_SPLIT_REGEX = /(?<=[。！？])|(?<=[.!?]["'”’)\]]*)(?=\s+|$)/u;
const HAS_SURROGATE_REGEX = /[\uD800-\uDFFF]/;
const ZERO_WIDTH_REGEX = /[\u200B\uFEFF]/g;

const IGNORED_TAGS = new Set([
	'SCRIPT',
	'STYLE',
	'SVG',
	'NOSCRIPT',
	'BUTTON',
	'SELECT',
	'OPTION',
	'HEAD',
	'META'
]);

const BLOCK_TAGS = new Set([
	'DIV',
	'LI',
	'P',
	'H1',
	'H2',
	'H3',
	'H4',
	'H5',
	'H6',
	'BLOCKQUOTE',
	'PRE',
	'TD',
	'TH',
	'ARTICLE',
	'SECTION'
]);

// Laser-focused skip matchers so editor classes like "cursor-text" or "multi-line" are never skipped.
const SKIP_TOKEN_CLASS_REGEX =
	/(?:^|\s)(?:listview-caret-self|text-caret-usertag|ti|ti-[a-z0-9-]+)(?=\s|$)/;

const SKIP_OVERLAY_CLASS_REGEX =
	/(?:^|\s|[-_])(?:tooltip|spinner|dropdown|toaster|statusbar|backlink|backlinks)(?:$|\s|[-_])/i;

const NON_EDITOR_CONTAINER_CLASS_REGEX =
	/(?:^|\s|[-_])(?:cmdpal|command-palette|modal|dialog|dropdown|toaster|statusbar|sidebar)(?:$|\s|[-_])/i;

const NON_EDIT_KEYS = new Set([
	'ArrowUp',
	'ArrowDown',
	'ArrowLeft',
	'ArrowRight',
	'Home',
	'End',
	'PageUp',
	'PageDown',
	'Escape',
	'Shift',
	'Control',
	'Alt',
	'Meta',
	'CapsLock',
	'NumLock',
	'ScrollLock',
	'Tab',
	'ContextMenu',
	'F1',
	'F2',
	'F3',
	'F4',
	'F5',
	'F6',
	'F7',
	'F8',
	'F9',
	'F10',
	'F11',
	'F12'
]);

const LIVE_INPUT_WINDOW_MS = 350;
const OPTIMISTIC_FALLBACK_DELAY_MS = 8;
const FALLBACK_STALE_MS = 2000;
const TOOLTIP_IDLE_DELAY_MS = 180;

/** @type {Map<string, Intl.NumberFormat | null>} */
const NUMBER_FORMATTER_CACHE = new Map();

/**
 * Count Unicode code points without allocating an array on the BMP fast path.
 * @param {string} str
 * @returns {number}
 */
function countCodePoints(str) {
	if (!str) return 0;
	if (!HAS_SURROGATE_REGEX.test(str)) {
		return str.length;
	}
	let count = 0;
	for (let i = 0; i < str.length; i++) {
		const code = str.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
			const next = str.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				i += 1;
			}
		}
		count += 1;
	}
	return count;
}

/**
 * Count words in a string across space-delimited and CJK scripts.
 * @param {string} text
 * @returns {number}
 */
function countWords(text) {
	if (!text) return 0;
	const matches = text.match(WORD_REGEX);
	return matches ? matches.length : 0;
}

/**
 * Count Unicode code points (characters), excluding line breaks.
 * @param {string} text
 * @returns {{ characters: number, charactersNoSpaces: number }}
 */
function countCharacters(text) {
	if (!text) return { characters: 0, charactersNoSpaces: 0 };
	const withoutLineBreaks =
		text.indexOf('\n') === -1 && text.indexOf('\r') === -1
			? text
			: text.replace(/[\r\n]+/g, '');
	const characters = countCodePoints(withoutLineBreaks);
	const withoutSpaces = withoutLineBreaks.replace(/\s+/g, '');
	const charactersNoSpaces = countCodePoints(withoutSpaces);
	return { characters, charactersNoSpaces };
}

/**
 * Count sentences in a single line or multiline string.
 * @param {string} text
 * @returns {number}
 */
function countSentences(text) {
	if (!text) return 0;
	let total = 0;
	const lines = text.split(/\r?\n/);
	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const parts = trimmed.split(SENTENCE_SPLIT_REGEX);
		for (const part of parts) {
			if (HAS_ALNUM_REGEX.test(part)) {
				total += 1;
			}
		}
	}
	return total;
}

/**
 * Compute full text statistics for a string.
 * @param {string} text
 * @returns {{ words: number, characters: number, charactersNoSpaces: number, sentences: number }}
 */
function computeTextStats(text) {
	if (!text) {
		return { words: 0, characters: 0, charactersNoSpaces: 0, sentences: 0 };
	}
	const { characters, charactersNoSpaces } = countCharacters(text);
	return {
		words: countWords(text),
		characters,
		charactersNoSpaces,
		sentences: countSentences(text)
	};
}

/**
 * Extract readable plain text from Thymer line-item segments.
 * Preserves inline word boundaries (e.g. bold/italic spans inside one word)
 * and ignores non-text icon identifiers or raw internal GUIDs.
 *
 * @param {PluginLineItemSegment[]|null|undefined} segments
 * @param {{ resolveRecordName?: (guid: string) => string, resolveUserName?: (guid: string) => string }} [resolvers]
 * @returns {string}
 */
function extractTextFromSegments(segments, resolvers) {
	if (!segments || !segments.length) return '';
	const parts = [];
	for (const seg of segments) {
		if (!seg) continue;
		const type = seg.type;
		const val = seg.text;

		if (type === 'icon') {
			continue;
		}
		if (type === 'linkobj') {
			if (val && typeof val === 'object') {
				const title = typeof val.title === 'string' && val.title.length > 0 ? val.title : '';
				const link = typeof val.link === 'string' ? val.link : '';
				parts.push(title || link);
			}
			continue;
		}
		if (type === 'ref') {
			if (val && typeof val === 'object') {
				if (typeof val.title === 'string' && val.title.length > 0) {
					parts.push(val.title);
				} else if (typeof val.guid === 'string' && resolvers && resolvers.resolveRecordName) {
					parts.push(resolvers.resolveRecordName(val.guid) || '');
				}
			}
			continue;
		}
		if (type === 'mention') {
			if (typeof val === 'string' && resolvers && resolvers.resolveUserName) {
				parts.push(resolvers.resolveUserName(val) || '');
			}
			continue;
		}
		if (type === 'datetime') {
			if (typeof val === 'string') {
				parts.push(val);
			}
			continue;
		}
		if (typeof val === 'string') {
			parts.push(val);
		}
	}
	return parts.join('');
}

/**
 * Determine whether a line item should be counted.
 * @param {string|null|undefined} type
 * @returns {boolean}
 */
function isCountableLineType(type) {
	if (!type) return true;
	return !SKIP_LINE_TYPES.has(type);
}

/**
 * Determine whether a DOM element is non-content UI chrome (carets, icons, tooltips, etc.).
 * @param {any} el
 * @returns {boolean}
 */
function isSkippedElement(el) {
	if (!el || el.nodeType !== 1) return false;
	const tag = el.tagName;
	if (tag && IGNORED_TAGS.has(tag)) return true;
	if (typeof el.getAttribute === 'function' && el.getAttribute('aria-hidden') === 'true') {
		return true;
	}
	const cls = typeof el.className === 'string' ? el.className : '';
	if (cls) {
		if (SKIP_TOKEN_CLASS_REGEX.test(cls)) return true;
		if (SKIP_OVERLAY_CLASS_REGEX.test(cls)) return true;
	}
	return false;
}

/**
 * Check if a DOM node or any of its ancestors up to rootEl is non-content UI chrome.
 * @param {any} node
 * @param {any} rootEl
 * @returns {boolean}
 */
function isInsideIgnoredArea(node, rootEl) {
	let cur = node && node.nodeType === 1 ? node : node && node.parentElement;
	while (cur && cur !== rootEl) {
		if (isSkippedElement(cur)) return true;
		cur = cur.parentElement;
	}
	return false;
}

/**
 * Determine whether keyboard focus is currently in a non-note UI input
 * (such as command palette, dialog, search box, or sidebar).
 * @param {any} target
 * @returns {boolean}
 */
function isNonEditorTarget(target) {
	if (!target || target.nodeType !== 1) return false;
	const tag = target.tagName;
	if (tag === 'INPUT' || tag === 'SELECT') return true;
	let cur = target;
	while (cur && cur.nodeType === 1) {
		if (typeof cur.getAttribute === 'function') {
			const role = cur.getAttribute('role');
			if (role === 'dialog' || role === 'menu' || role === 'listbox' || role === 'combobox') {
				return true;
			}
		}
		const cls = typeof cur.className === 'string' ? cur.className : '';
		if (cls && NON_EDITOR_CONTAINER_CLASS_REGEX.test(cls)) {
			return true;
		}
		cur = cur.parentElement;
	}
	return false;
}

/**
 * Fast, reflow-free live text extraction from a line DOM node,
 * stripping zero-width editor caret placeholders and skipping UI/icon overlays.
 *
 * @param {any} rootNode
 * @param {{ oldTextByNode?: Map<any, string>, skipNodes?: Set<any>, removedByParent?: Map<any, any[]> }} [beforeCtx]
 * @returns {string}
 */
function extractLiveTextFromNode(rootNode, beforeCtx) {
	if (!rootNode) return '';
	const parts = [];

	const walk = (node) => {
		if (!node) return;
		if (beforeCtx && beforeCtx.skipNodes && beforeCtx.skipNodes.has(node)) {
			return;
		}
		if (node.nodeType === 3) {
			let val =
				beforeCtx && beforeCtx.oldTextByNode && beforeCtx.oldTextByNode.has(node)
					? beforeCtx.oldTextByNode.get(node)
					: node.nodeValue;
			if (val) {
				if (val.indexOf('\u200B') !== -1 || val.indexOf('\uFEFF') !== -1) {
					val = val.replace(ZERO_WIDTH_REGEX, '');
				}
				if (val) parts.push(val);
			}
			return;
		}
		if (node.nodeType !== 1) return;
		if (isSkippedElement(node)) return;
		if (node.tagName === 'BR') {
			parts.push('\n');
			return;
		}
		const children = node.childNodes;
		if (children) {
			for (let i = 0; i < children.length; i++) {
				walk(children[i]);
			}
		}
		if (beforeCtx && beforeCtx.removedByParent && beforeCtx.removedByParent.has(node)) {
			const removed = beforeCtx.removedByParent.get(node);
			for (const rNode of removed) {
				walk(rNode);
			}
		}
	};

	walk(rootNode);
	return parts.join('');
}

/**
 * Check if an element carries a known line item GUID attribute.
 * @param {any} el
 * @param {Map<string, any>} byLineGuid
 * @returns {string | null}
 */
function matchElementLineGuid(el, byLineGuid) {
	if (!el || el.nodeType !== 1 || !byLineGuid || byLineGuid.size === 0) return null;
	if (typeof el.getAttribute === 'function') {
		const attrs = ['data-guid', 'data-item-guid', 'data-line-guid', 'data-id', 'id'];
		for (const attr of attrs) {
			const val = el.getAttribute(attr);
			if (val && byLineGuid.has(val)) return val;
		}
	}
	if (el.dataset && typeof el.dataset === 'object') {
		for (const key in el.dataset) {
			const val = el.dataset[key];
			if (val && byLineGuid.has(val)) return val;
		}
	}
	return null;
}

/**
 * Format an integer with optional locale grouping using a cached Intl.NumberFormat.
 * @param {number} n
 * @param {string} [locale]
 * @returns {string}
 */
function formatNumber(n, locale) {
	const safe = Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
	const key = locale || '';
	let formatter = NUMBER_FORMATTER_CACHE.get(key);
	if (formatter === undefined) {
		try {
			formatter =
				typeof Intl !== 'undefined' && typeof Intl.NumberFormat === 'function'
					? new Intl.NumberFormat(key || undefined)
					: null;
		} catch {
			formatter = null;
		}
		NUMBER_FORMATTER_CACHE.set(key, formatter);
	}
	return formatter ? formatter.format(safe) : String(safe);
}

/**
 * Return singular or plural unit label.
 * @param {number} n
 * @param {string} singular
 * @param {string} plural
 * @returns {string}
 */
function pluralize(n, singular, plural) {
	return n === 1 ? singular : plural;
}

/**
 * Estimate reading time label from word count.
 * @param {number} words
 * @param {number} wpm
 * @returns {string}
 */
function formatReadingTime(words, wpm) {
	const safeWpm = wpm > 0 ? wpm : 225;
	if (words <= 0) return '0 min read';
	const minutes = words / safeWpm;
	if (minutes < 1) {
		const seconds = Math.max(1, Math.round(minutes * 60));
		return `${seconds} sec read`;
	}
	const rounded = Math.ceil(minutes);
	return `${rounded} min read`;
}

/**
 * Estimate page count from word count (e.g. 300 words/page).
 * @param {number} words
 * @param {number} wordsPerPage
 * @returns {string}
 */
function formatPageCount(words, wordsPerPage) {
	const safeWpp = wordsPerPage > 0 ? wordsPerPage : 300;
	if (words <= 0) return '0';
	return (words / safeWpp).toFixed(1);
}

/**
 * Normalize user settings from plugin.json custom config.
 * @param {any} rawCustom
 */
function normalizeSettings(rawCustom) {
	const custom = rawCustom && typeof rawCustom === 'object' ? rawCustom : {};
	const validModes = new Set(DISPLAY_MODES.map((m) => m.id));
	const displayMode = validModes.has(custom.displayMode)
		? custom.displayMode
		: DEFAULT_SETTINGS.displayMode;
	const wordsPerMinute =
		typeof custom.wordsPerMinute === 'number' && custom.wordsPerMinute > 0
			? Math.round(custom.wordsPerMinute)
			: DEFAULT_SETTINGS.wordsPerMinute;
	const wordsPerPage =
		typeof custom.wordsPerPage === 'number' && custom.wordsPerPage > 0
			? Math.round(custom.wordsPerPage)
			: DEFAULT_SETTINGS.wordsPerPage;

	return {
		displayMode,
		countSelection:
			typeof custom.countSelection === 'boolean'
				? custom.countSelection
				: DEFAULT_SETTINGS.countSelection,
		excludeSpaces:
			typeof custom.excludeSpaces === 'boolean'
				? custom.excludeSpaces
				: DEFAULT_SETTINGS.excludeSpaces,
		includeTitle:
			typeof custom.includeTitle === 'boolean'
				? custom.includeTitle
				: DEFAULT_SETTINGS.includeTitle,
		includeCodeBlocks:
			typeof custom.includeCodeBlocks === 'boolean'
				? custom.includeCodeBlocks
				: DEFAULT_SETTINGS.includeCodeBlocks,
		hideWhenNoNote:
			typeof custom.hideWhenNoNote === 'boolean'
				? custom.hideWhenNoNote
				: DEFAULT_SETTINGS.hideWhenNoNote,
		wordsPerMinute,
		wordsPerPage,
		numberLocale:
			typeof custom.numberLocale === 'string'
				? custom.numberLocale
				: DEFAULT_SETTINGS.numberLocale
	};
}

class Plugin extends AppPlugin {
	_unloaded = false;
	_eventIds = [];
	_commands = [];
	_statusBarItem = null;
	_activeDropdown = null;
	_activeToaster = null;
	_selectionTimer = null;
	_selectionRaf = null;
	_tooltipTimer = null;
	_fallbackStaleTimer = null;
	_optimisticTimers = new Set();

	_onSelectionChange = null;
	_onKeyDown = null;
	_onEditInput = null;
	_eventTarget = null;
	_panelObserver = null;
	_observedPanelEl = null;
	_lastEditInputAt = 0;
	_inputSeq = 0;
	_domHandledSeq = 0;

	_activeRecordGuid = null;
	_activeRecordName = '';
	_titleStats = { words: 0, characters: 0, charactersNoSpaces: 0, sentences: 0 };

	_totalWords = 0;
	_totalCharacters = 0;
	_totalCharactersNoSpaces = 0;
	_totalSentences = 0;
	_totalLines = 0;

	/** @type {Map<string, { words: number, characters: number, charactersNoSpaces: number, sentences: number, lines: number, isCodeBlock: boolean, isCodeLine: boolean }>} */
	_byLineGuid = new Map();
	_recalcInProgress = false;
	_recalcDirty = false;

	/** @type {Map<any, { guid: string | null, baseStats: { words: number, characters: number, charactersNoSpaces: number, sentences: number }, liveStats: { words: number, characters: number, charactersNoSpaces: number, sentences: number }, liveText: string }>} */
	_liveByElement = new Map();

	// Optimistic per-keystroke delta used only when an edit keystroke does not trigger
	// an observed DOM mutation within OPTIMISTIC_FALLBACK_DELAY_MS.
	_optimisticDelta = { words: 0, characters: 0, charactersNoSpaces: 0 };
	/** @type {{ wordsDelta: number, charsDelta: number, charsNoSpacesDelta: number, wasInWord: boolean }[]} */
	_optimisticStack = [];
	_optimisticInWord = false;
	_lastKeydownOptimistic = null;

	/** @type {{ words: number, characters: number, charactersNoSpaces: number, sentences: number } | null} */
	_selectionStats = null;

	/** @type {Map<string, string>} */
	_userNameCache = new Map();

	_settings = normalizeSettings(null);
	_lastRenderedLabel = null;
	_lastRenderedTooltip = null;
	_lastVisible = null;

	onLoad() {
		this._unloaded = false;
		this._eventIds = [];
		this._commands = [];
		this._statusBarItem = null;
		this._activeDropdown = null;
		this._activeToaster = null;
		this._selectionTimer = null;
		this._selectionRaf = null;
		this._tooltipTimer = null;
		this._fallbackStaleTimer = null;
		this._optimisticTimers = new Set();
		this._panelObserver = null;
		this._observedPanelEl = null;
		this._lastEditInputAt = 0;
		this._inputSeq = 0;
		this._domHandledSeq = 0;

		this._activeRecordGuid = null;
		this._activeRecordName = '';
		this._titleStats = { words: 0, characters: 0, charactersNoSpaces: 0, sentences: 0 };

		this._totalWords = 0;
		this._totalCharacters = 0;
		this._totalCharactersNoSpaces = 0;
		this._totalSentences = 0;
		this._totalLines = 0;

		this._byLineGuid = new Map();
		this._liveByElement = new Map();
		this._resetOptimisticState();
		this._recalcInProgress = false;
		this._recalcDirty = false;

		this._selectionStats = null;
		this._userNameCache = new Map();
		this._lastRenderedLabel = null;
		this._lastRenderedTooltip = null;
		this._lastVisible = null;

		this._settings = this._readSettings();
		this._rebuildUserCache();

		this.ui.injectCSS(`
			.twc-stats-grid {
				display: grid;
				grid-template-columns: 1fr auto;
				gap: 4px 16px;
				margin-top: 6px;
				font-variant-numeric: tabular-nums;
			}
			.twc-stats-label {
				opacity: 0.78;
			}
			.twc-stats-value {
				font-weight: 600;
				text-align: right;
			}
			.twc-stats-section {
				margin-top: 10px;
				padding-top: 8px;
				border-top: 1px solid rgba(128, 128, 128, 0.25);
			}
			.twc-stats-heading {
				font-size: 0.85em;
				font-weight: 600;
				opacity: 0.7;
				text-transform: uppercase;
				letter-spacing: 0.04em;
				margin-bottom: 4px;
			}
		`);

		this._statusBarItem = this.ui.addStatusBarItem({
			label: '—',
			icon: 'abc',
			tooltip: 'Open a note to see word and character counts',
			onClick: () => this._handleStatusBarClick()
		});

		this._commands.push(
			this.ui.addCommandPaletteCommand({
				label: 'Word Count: Show Note Statistics',
				icon: 'ti-abc',
				onSelected: () => this._showDetailedStats()
			})
		);

		this._commands.push(
			this.ui.addCommandPaletteCommand({
				label: 'Word Count: Cycle Display Format',
				icon: 'ti-abc',
				onSelected: () => this._cycleDisplayMode()
			})
		);

		this._setupDomListeners();
		this._registerEvents();
		this._refreshFromActivePanel();
	}

	onUnload() {
		this._unloaded = true;

		if (this._selectionTimer != null) {
			clearTimeout(this._selectionTimer);
			this._selectionTimer = null;
		}
		if (this._selectionRaf != null && typeof cancelAnimationFrame === 'function') {
			cancelAnimationFrame(this._selectionRaf);
			this._selectionRaf = null;
		}
		if (this._tooltipTimer != null) {
			clearTimeout(this._tooltipTimer);
			this._tooltipTimer = null;
		}
		if (this._fallbackStaleTimer != null) {
			clearTimeout(this._fallbackStaleTimer);
			this._fallbackStaleTimer = null;
		}
		this._clearOptimisticTimers();
		this._disconnectPanelObserver();
		this._teardownDomListeners();

		if (Array.isArray(this._eventIds) && this.events && typeof this.events.off === 'function') {
			for (const id of this._eventIds) {
				this.events.off(id);
			}
			this._eventIds = [];
		}

		if (this._activeDropdown) {
			try {
				this._activeDropdown.destroy();
			} catch {
				// Ignore if already closed
			}
			this._activeDropdown = null;
		}

		if (this._activeToaster) {
			try {
				this._activeToaster.destroy();
			} catch {
				// Ignore if already closed
			}
			this._activeToaster = null;
		}

		if (Array.isArray(this._commands)) {
			for (const cmd of this._commands) {
				if (cmd && typeof cmd.remove === 'function') {
					cmd.remove();
				}
			}
			this._commands = [];
		}

		if (this._statusBarItem) {
			if (typeof this._statusBarItem.remove === 'function') {
				this._statusBarItem.remove();
			}
			this._statusBarItem = null;
		}

		if (this._byLineGuid) this._byLineGuid.clear();
		if (this._liveByElement) this._liveByElement.clear();
		if (this._userNameCache) this._userNameCache.clear();
		this._resetOptimisticState();
		this._selectionStats = null;
	}

	_clearOptimisticTimers() {
		if (!this._optimisticTimers) return;
		for (const id of this._optimisticTimers) {
			clearTimeout(id);
		}
		this._optimisticTimers.clear();
	}

	_resetOptimisticState() {
		this._clearOptimisticTimers();
		this._optimisticDelta = { words: 0, characters: 0, charactersNoSpaces: 0 };
		this._optimisticStack = [];
		this._optimisticInWord = false;
		this._lastKeydownOptimistic = null;
	}

	_clearLiveOverlays() {
		if (this._liveByElement) this._liveByElement.clear();
		this._resetOptimisticState();
		if (this._fallbackStaleTimer != null) {
			clearTimeout(this._fallbackStaleTimer);
			this._fallbackStaleTimer = null;
		}
	}

	_ensureObserverAttached() {
		const panel = this.ui.getActivePanel();
		const panelEl = panel && typeof panel.getElement === 'function' ? panel.getElement() : null;
		const fallbackRoot =
			panelEl || (typeof document !== 'undefined' && document.body ? document.body : null);
		if (fallbackRoot && (this._observedPanelEl !== fallbackRoot || !this._panelObserver)) {
			this._attachPanelObserver(fallbackRoot);
		}
	}

	_setupDomListeners() {
		const doc = typeof document !== 'undefined' ? document : null;
		const win = typeof window !== 'undefined' ? window : null;
		const target =
			win && typeof win.addEventListener === 'function'
				? win
				: doc && typeof doc.addEventListener === 'function'
					? doc
					: null;
		this._eventTarget = target;

		if (doc && typeof doc.addEventListener === 'function') {
			this._onSelectionChange = () => this._scheduleSelectionUpdate();
			doc.addEventListener('selectionchange', this._onSelectionChange);
		}

		if (!target) return;

		this._onKeyDown = (e) => {
			if (this._unloaded || !e || !this._activeRecordGuid) return;
			const key = e.key;
			if (!key || NON_EDIT_KEYS.has(key)) {
				// Caret navigation resets optimistic word-boundary guess
				if (
					key === 'ArrowLeft' ||
					key === 'ArrowRight' ||
					key === 'ArrowUp' ||
					key === 'ArrowDown' ||
					key === 'Home' ||
					key === 'End'
				) {
					this._optimisticInWord = false;
				}
				return;
			}
			if (e.ctrlKey || e.metaKey || e.altKey) {
				const lower = key.toLowerCase();
				if (
					lower !== 'v' &&
					lower !== 'x' &&
					lower !== 'z' &&
					lower !== 'y' &&
					key !== 'Backspace' &&
					key !== 'Delete'
				) {
					return;
				}
			}

			this._ensureObserverAttached();
			this._lastEditInputAt = Date.now();
			const seq = ++this._inputSeq;

			// Schedule an 8ms optimistic fallback ONLY if no DOM mutation handles this keystroke
			const activeTarget =
				e.target || (typeof document !== 'undefined' ? document.activeElement : null);
			if (
				!this._activeDropdown &&
				!isNonEditorTarget(activeTarget) &&
				!e.ctrlKey &&
				!e.metaKey &&
				!e.altKey
			) {
				if (key.length === 1 || key === 'Backspace' || key === 'Enter') {
					this._lastKeydownOptimistic = { key, time: Date.now() };
					this._scheduleOptimisticKeystroke(seq, key);
				}
			}
		};

		this._onEditInput = (e) => {
			if (this._unloaded || !this._activeRecordGuid) return;
			this._ensureObserverAttached();
			const now = Date.now();
			this._lastEditInputAt = now;
			const seq = ++this._inputSeq;

			if (
				e &&
				e.type === 'beforeinput' &&
				!this._activeDropdown &&
				!isNonEditorTarget(e.target)
			) {
				const recentKd =
					this._lastKeydownOptimistic && now - this._lastKeydownOptimistic.time < 30
						? this._lastKeydownOptimistic.key
						: null;
				if (e.inputType === 'insertText' && typeof e.data === 'string' && e.data.length > 0) {
					if (recentKd !== e.data) {
						this._scheduleOptimisticText(seq, e.data);
					}
				} else if (e.inputType === 'deleteContentBackward') {
					if (recentKd !== 'Backspace') {
						this._scheduleOptimisticKeystroke(seq, 'Backspace');
					}
				}
			}
		};

		const opts = { capture: true, passive: true };
		target.addEventListener('keydown', this._onKeyDown, opts);
		target.addEventListener('beforeinput', this._onEditInput, opts);
		target.addEventListener('input', this._onEditInput, opts);
		target.addEventListener('paste', this._onEditInput, opts);
		target.addEventListener('cut', this._onEditInput, opts);
		target.addEventListener('compositionstart', this._onEditInput, opts);
		target.addEventListener('compositionupdate', this._onEditInput, opts);
		target.addEventListener('compositionend', this._onEditInput, opts);
	}

	_teardownDomListeners() {
		const doc = typeof document !== 'undefined' ? document : null;
		if (this._onSelectionChange && doc && typeof doc.removeEventListener === 'function') {
			doc.removeEventListener('selectionchange', this._onSelectionChange);
			this._onSelectionChange = null;
		}

		const target = this._eventTarget;
		this._eventTarget = null;
		if (!target || typeof target.removeEventListener !== 'function') return;

		const opts = { capture: true, passive: true };
		if (this._onKeyDown) {
			target.removeEventListener('keydown', this._onKeyDown, opts);
			this._onKeyDown = null;
		}
		if (this._onEditInput) {
			target.removeEventListener('beforeinput', this._onEditInput, opts);
			target.removeEventListener('input', this._onEditInput, opts);
			target.removeEventListener('paste', this._onEditInput, opts);
			target.removeEventListener('cut', this._onEditInput, opts);
			target.removeEventListener('compositionstart', this._onEditInput, opts);
			target.removeEventListener('compositionupdate', this._onEditInput, opts);
			target.removeEventListener('compositionend', this._onEditInput, opts);
			this._onEditInput = null;
		}
	}

	_scheduleOptimisticKeystroke(seq, key) {
		const timerId = setTimeout(() => {
			this._optimisticTimers.delete(timerId);
			if (this._unloaded || !this._activeRecordGuid || this._recalcInProgress) return;
			if (this._domHandledSeq >= seq) return;
			this._applyOptimisticKey(key);
		}, OPTIMISTIC_FALLBACK_DELAY_MS);
		this._optimisticTimers.add(timerId);
	}

	_scheduleOptimisticText(seq, text) {
		const timerId = setTimeout(() => {
			this._optimisticTimers.delete(timerId);
			if (this._unloaded || !this._activeRecordGuid || this._recalcInProgress) return;
			if (this._domHandledSeq >= seq) return;
			for (const ch of text) {
				this._applyOptimisticKey(ch);
			}
		}, OPTIMISTIC_FALLBACK_DELAY_MS);
		this._optimisticTimers.add(timerId);
	}

	_applyOptimisticKey(key) {
		if (key === 'Enter') {
			this._optimisticInWord = false;
			return;
		}
		if (key === 'Backspace') {
			if (this._optimisticStack.length > 0) {
				const last = this._optimisticStack.pop();
				this._optimisticDelta.words -= last.wordsDelta;
				this._optimisticDelta.characters -= last.charsDelta;
				this._optimisticDelta.charactersNoSpaces -= last.charsNoSpacesDelta;
				this._optimisticInWord = last.wasInWord;
			} else {
				this._optimisticDelta.characters -= 1;
				this._optimisticDelta.charactersNoSpaces -= 1;
			}
			this._scheduleFallbackStaleCleanup();
			this._updateStatusBar(true);
			return;
		}

		if (this._optimisticStack.length === 0) {
			try {
				const sel =
					typeof window !== 'undefined' && typeof window.getSelection === 'function'
						? window.getSelection()
						: null;
				if (
					sel &&
					sel.isCollapsed &&
					sel.anchorNode &&
					sel.anchorNode.nodeType === 3 &&
					typeof sel.anchorOffset === 'number' &&
					sel.anchorOffset > 0 &&
					typeof sel.anchorNode.nodeValue === 'string'
				) {
					const prevCh = sel.anchorNode.nodeValue[sel.anchorOffset - 1];
					if (prevCh && !CJK_SINGLE_REGEX.test(prevCh) && HAS_ALNUM_REGEX.test(prevCh)) {
						this._optimisticInWord = true;
					}
				}
			} catch {
				// Ignore selection read errors
			}
		}

		const wasInWord = this._optimisticInWord;
		const isSpace = /\s/.test(key);
		const isCjk = CJK_SINGLE_REGEX.test(key);
		const isWordChar = !isSpace && !isCjk && HAS_ALNUM_REGEX.test(key);
		const isJoiner = key === "'" || key === '’' || key === '-';

		let wordsDelta = 0;
		if (isCjk) {
			wordsDelta = 1;
			this._optimisticInWord = false;
		} else if (isWordChar) {
			if (!wasInWord) {
				wordsDelta = 1;
			}
			this._optimisticInWord = true;
		} else if (isJoiner && wasInWord) {
			this._optimisticInWord = true;
		} else {
			this._optimisticInWord = false;
		}

		const charsDelta = 1;
		const charsNoSpacesDelta = isSpace ? 0 : 1;

		this._optimisticDelta.words += wordsDelta;
		this._optimisticDelta.characters += charsDelta;
		this._optimisticDelta.charactersNoSpaces += charsNoSpacesDelta;
		this._optimisticStack.push({ wordsDelta, charsDelta, charsNoSpacesDelta, wasInWord });
		if (this._optimisticStack.length > 128) {
			this._optimisticStack.shift();
		}

		this._scheduleFallbackStaleCleanup();
		this._updateStatusBar(true);
	}

	_attachPanelObserver(panelEl) {
		if (typeof MutationObserver !== 'function') return;
		if (!panelEl) {
			this._disconnectPanelObserver();
			return;
		}
		if (this._observedPanelEl === panelEl && this._panelObserver) return;

		this._disconnectPanelObserver();
		this._observedPanelEl = panelEl;
		this._panelObserver = new MutationObserver((mutations) => {
			this._handlePanelMutations(mutations);
		});
		try {
			this._panelObserver.observe(panelEl, {
				characterData: true,
				characterDataOldValue: true,
				childList: true,
				subtree: true
			});
			if (panelEl.shadowRoot) {
				this._panelObserver.observe(panelEl.shadowRoot, {
					characterData: true,
					characterDataOldValue: true,
					childList: true,
					subtree: true
				});
			}
		} catch {
			this._disconnectPanelObserver();
		}
	}

	_disconnectPanelObserver() {
		if (this._panelObserver) {
			try {
				this._panelObserver.disconnect();
			} catch {
				// Ignore
			}
			this._panelObserver = null;
		}
		this._observedPanelEl = null;
	}

	_scheduleFallbackStaleCleanup() {
		if (this._fallbackStaleTimer != null) {
			clearTimeout(this._fallbackStaleTimer);
		}
		this._fallbackStaleTimer = setTimeout(() => {
			this._fallbackStaleTimer = null;
			if (this._unloaded) return;
			const hadLive =
				(this._liveByElement && this._liveByElement.size > 0) ||
				this._optimisticDelta.words !== 0 ||
				this._optimisticDelta.characters !== 0 ||
				this._optimisticDelta.charactersNoSpaces !== 0;
			if (hadLive) {
				if (this._liveByElement) this._liveByElement.clear();
				this._resetOptimisticState();
				this._updateStatusBar();
			}
		}, FALLBACK_STALE_MS);
	}

	/**
	 * Process live DOM mutations inside the active panel synchronously (0ms latency)
	 * so character and word counts update in the exact same paint frame as typing.
	 * @param {MutationRecord[]} mutations
	 */
	_handlePanelMutations(mutations) {
		if (this._unloaded || !this._activeRecordGuid || this._recalcInProgress) return;
		if (Date.now() - this._lastEditInputAt > LIVE_INPUT_WINDOW_MS) return;

		const panelEl = this._observedPanelEl;
		if (!panelEl) return;

		/** @type {Map<any, { guid: string | null, muts: MutationRecord[] }>} */
		const mutationsByBlock = new Map();

		for (const m of mutations) {
			if (!m || !m.target) continue;
			if (m.type !== 'characterData' && m.type !== 'childList') continue;

			// Ignore childList mutations that only add/remove skipped UI nodes (e.g. caret movement)
			if (m.type === 'childList') {
				let hasRelevantNode = false;
				if (m.addedNodes) {
					for (let i = 0; i < m.addedNodes.length; i++) {
						const n = m.addedNodes[i];
						if (n.nodeType === 3 || (n.nodeType === 1 && !isSkippedElement(n))) {
							hasRelevantNode = true;
							break;
						}
					}
				}
				if (!hasRelevantNode && m.removedNodes) {
					for (let i = 0; i < m.removedNodes.length; i++) {
						const n = m.removedNodes[i];
						if (n.nodeType === 3 || (n.nodeType === 1 && !isSkippedElement(n))) {
							hasRelevantNode = true;
							break;
						}
					}
				}
				if (!hasRelevantNode) continue;
			}

			if (isInsideIgnoredArea(m.target, panelEl)) continue;

			// Walk up to find the innermost line block element AND any enclosing known line GUID
			let cur = m.target.nodeType === 1 ? m.target : m.target.parentElement;
			let matchedGuid = null;
			let blockEl = null;
			let inCode = false;

			while (cur && cur !== panelEl) {
				if (isSkippedElement(cur)) {
					blockEl = null;
					matchedGuid = null;
					break;
				}
				if (cur.tagName === 'PRE' || cur.tagName === 'CODE') {
					inCode = true;
				}
				if (!matchedGuid) {
					const guid = matchElementLineGuid(cur, this._byLineGuid);
					if (guid) matchedGuid = guid;
				}
				if (!blockEl && BLOCK_TAGS.has(cur.tagName)) {
					blockEl = cur;
				}
				cur = cur.parentElement;
			}

			if (!blockEl && m.target.parentElement && m.target.parentElement !== panelEl) {
				blockEl = m.target.parentElement;
			}
			if (!blockEl || blockEl === panelEl) continue;

			if (matchedGuid) {
				const committed = this._byLineGuid.get(matchedGuid);
				if (committed) {
					if (committed.lines === 0 && !committed.isCodeLine) continue;
					if (!this._settings.includeCodeBlocks && (committed.isCodeBlock || committed.isCodeLine)) {
						continue;
					}
				}
			} else if (!this._settings.includeCodeBlocks && inCode) {
				continue;
			}

			// Avoid nested double-counting if an ancestor block is already tracked
			let trackedBlock = blockEl;
			let anc = blockEl.parentElement;
			while (anc && anc !== panelEl) {
				if (this._liveByElement.has(anc)) {
					trackedBlock = anc;
					break;
				}
				anc = anc.parentElement;
			}

			let bucket = mutationsByBlock.get(trackedBlock);
			if (!bucket) {
				bucket = { guid: matchedGuid, muts: [] };
				mutationsByBlock.set(trackedBlock, bucket);
			} else if (!bucket.guid && matchedGuid) {
				bucket.guid = matchedGuid;
			}
			bucket.muts.push(m);
		}

		if (mutationsByBlock.size === 0) return;

		// Real DOM mutation observed -> supersede any pending optimistic guess
		this._domHandledSeq = this._inputSeq;
		this._resetOptimisticState();

		for (const [blockEl, { guid, muts }] of mutationsByBlock.entries()) {
			const liveText = extractLiveTextFromNode(blockEl);
			const liveStats = computeTextStats(liveText);

			const existing = this._liveByElement.get(blockEl);
			if (existing) {
				existing.liveStats = liveStats;
				existing.liveText = liveText;
				if (!existing.guid && guid) existing.guid = guid;
			} else {
				const oldTextByNode = new Map();
				const skipNodes = new Set();
				const removedByParent = new Map();

				for (const m of muts) {
					if (m.type === 'characterData') {
						if (!oldTextByNode.has(m.target)) {
							oldTextByNode.set(m.target, m.oldValue || '');
						}
					} else if (m.type === 'childList') {
						if (m.addedNodes) {
							for (let i = 0; i < m.addedNodes.length; i++) {
								skipNodes.add(m.addedNodes[i]);
							}
						}
						if (m.removedNodes && m.removedNodes.length > 0) {
							let arr = removedByParent.get(m.target);
							if (!arr) {
								arr = [];
								removedByParent.set(m.target, arr);
							}
							for (let i = 0; i < m.removedNodes.length; i++) {
								arr.push(m.removedNodes[i]);
							}
						}
					}
				}

				const beforeText = extractLiveTextFromNode(blockEl, {
					oldTextByNode,
					skipNodes,
					removedByParent
				});
				const baseStats = computeTextStats(beforeText);

				this._liveByElement.set(blockEl, {
					guid,
					baseStats,
					liveStats,
					liveText
				});
			}
		}

		this._scheduleFallbackStaleCleanup();
		// Synchronous label update in the mutation microtask -> painted on the exact same frame (0ms lag)
		this._updateStatusBar(true);
	}

	_reconcileLiveOverlays(committedGuid, committedText) {
		this._domHandledSeq = this._inputSeq;
		this._resetOptimisticState();

		if (!this._liveByElement || this._liveByElement.size === 0) return;

		let removedByGuid = false;
		if (committedGuid) {
			for (const [el, entry] of this._liveByElement.entries()) {
				if (entry.guid === committedGuid) {
					this._liveByElement.delete(el);
					removedByGuid = true;
				}
			}
		}
		if (removedByGuid) return;

		if (this._liveByElement.size === 1) {
			this._liveByElement.clear();
			return;
		}

		const normalizedCommitted = (committedText || '').trim();
		for (const [el, entry] of this._liveByElement.entries()) {
			if ((el && el.isConnected === false) || entry.liveText.trim() === normalizedCommitted) {
				this._liveByElement.delete(el);
			}
		}
	}

	_readSettings() {
		try {
			const cfg = this.getConfiguration();
			return normalizeSettings(cfg && cfg.custom);
		} catch {
			return normalizeSettings(null);
		}
	}

	_rebuildUserCache() {
		if (!this._userNameCache) {
			this._userNameCache = new Map();
		} else {
			this._userNameCache.clear();
		}
		try {
			const users = this.data.getActiveUsers();
			if (Array.isArray(users)) {
				for (const user of users) {
					if (user && user.guid) {
						const name =
							typeof user.getDisplayName === 'function' ? user.getDisplayName() : '';
						if (name) {
							this._userNameCache.set(user.guid, name);
						}
					}
				}
			}
		} catch {
			// Ignore if users API is unavailable during early startup
		}
	}

	_getSegmentResolvers() {
		return {
			resolveRecordName: (guid) => {
				try {
					const rec = this.data.getRecord(guid);
					return rec && typeof rec.getName === 'function' ? rec.getName() || '' : '';
				} catch {
					return '';
				}
			},
			resolveUserName: (guid) => {
				return this._userNameCache.get(guid) || '';
			}
		};
	}

	_registerEvents() {
		const on = (eventName, handler) => {
			const id = this.events.on(eventName, handler);
			this._eventIds.push(id);
		};

		on('panel.navigated', () => this._refreshFromActivePanel());
		on('panel.focused', () => this._refreshFromActivePanel());
		on('panel.closed', () => this._refreshFromActivePanel());

		on('record.updated', (ev) => {
			if (!this._activeRecordGuid || ev.recordGuid !== this._activeRecordGuid) return;
			const rec = this.data.getRecord(this._activeRecordGuid);
			if (rec) {
				this._activeRecordName = rec.getName() || '';
				this._titleStats = computeTextStats(this._activeRecordName);
				this._updateStatusBar();
			}
		});

		on('lineitem.created', (ev) => {
			const guid = ev.lineItemGuid;
			if (!guid || ev.recordGuid !== this._activeRecordGuid) return;
			if (this._recalcInProgress) {
				this._recalcDirty = true;
				return;
			}
			if (this._byLineGuid.has(guid)) return;

			const countable = isCountableLineType(ev.type);
			const parentEntry = ev.parentGuid ? this._byLineGuid.get(ev.parentGuid) : null;
			const isCodeLine = Boolean(parentEntry && (parentEntry.isCodeBlock || parentEntry.isCodeLine));

			if (!countable) {
				this._byLineGuid.set(guid, {
					words: 0,
					characters: 0,
					charactersNoSpaces: 0,
					sentences: 0,
					lines: 0,
					isCodeBlock: false,
					isCodeLine
				});
				return;
			}

			const shouldCount = this._settings.includeCodeBlocks || !isCodeLine;
			const entry = {
				words: 0,
				characters: 0,
				charactersNoSpaces: 0,
				sentences: 0,
				lines: shouldCount ? 1 : 0,
				isCodeBlock: false,
				isCodeLine
			};
			this._byLineGuid.set(guid, entry);
			this._totalLines += entry.lines;
			this._updateStatusBar();
		});

		on('lineitem.updated', (ev) => {
			const guid = ev.lineItemGuid;
			if (!guid || ev.recordGuid !== this._activeRecordGuid) return;
			if (this._recalcInProgress) {
				this._recalcDirty = true;
				return;
			}

			// If highlight language changed on a block while code blocks are excluded,
			// do a full recalc so child code lines are reclassified accurately.
			if (!this._settings.includeCodeBlocks && ev.metaProperties && !ev.hasSegments()) {
				this._fullRecalc();
				return;
			}

			if (!ev.hasSegments()) return;

			const prev = this._byLineGuid.get(guid);
			if (prev && prev.lines === 0 && !prev.isCodeLine) {
				// Non-countable item type (e.g. ref/image/media)
				return;
			}

			const isCodeBlock = prev ? prev.isCodeBlock : false;
			const isCodeLine = prev ? prev.isCodeLine : false;
			const shouldCount = this._settings.includeCodeBlocks || (!isCodeBlock && !isCodeLine);

			const segments = ev.getSegments();
			const committedText =
				shouldCount && segments
					? extractTextFromSegments(segments, this._getSegmentResolvers())
					: '';
			const stats =
				shouldCount && segments
					? computeTextStats(committedText)
					: { words: 0, characters: 0, charactersNoSpaces: 0, sentences: 0 };

			const nextEntry = {
				words: stats.words,
				characters: stats.characters,
				charactersNoSpaces: stats.charactersNoSpaces,
				sentences: stats.sentences,
				lines: shouldCount ? 1 : 0,
				isCodeBlock,
				isCodeLine
			};

			const prevEntry = prev || {
				words: 0,
				characters: 0,
				charactersNoSpaces: 0,
				sentences: 0,
				lines: 0
			};

			this._totalWords += nextEntry.words - prevEntry.words;
			this._totalCharacters += nextEntry.characters - prevEntry.characters;
			this._totalCharactersNoSpaces +=
				nextEntry.charactersNoSpaces - prevEntry.charactersNoSpaces;
			this._totalSentences += nextEntry.sentences - prevEntry.sentences;
			this._totalLines += nextEntry.lines - prevEntry.lines;

			this._byLineGuid.set(guid, nextEntry);
			this._reconcileLiveOverlays(guid, committedText);
			this._updateStatusBar();
		});

		on('lineitem.moved', (ev) => {
			const guid = ev.lineItemGuid;
			if (!guid) return;
			if (ev.recordGuid !== this._activeRecordGuid && !this._byLineGuid.has(guid)) return;
			this._fullRecalc();
		});

		on('lineitem.undeleted', (ev) => {
			if (ev.recordGuid !== this._activeRecordGuid) return;
			this._fullRecalc();
		});

		on('lineitem.deleted', (ev) => {
			const guid = ev.lineItemGuid;
			if (!guid || ev.recordGuid !== this._activeRecordGuid) return;
			if (this._recalcInProgress) {
				this._recalcDirty = true;
				return;
			}
			this._clearLiveOverlays();
			const prev = this._byLineGuid.get(guid);
			if (prev) {
				this._totalWords -= prev.words;
				this._totalCharacters -= prev.characters;
				this._totalCharactersNoSpaces -= prev.charactersNoSpaces;
				this._totalSentences -= prev.sentences;
				this._totalLines -= prev.lines;
				this._byLineGuid.delete(guid);
				this._updateStatusBar();
			}
		});

		on('user.updated', () => {
			this._rebuildUserCache();
		});

		on('global-plugin.updated', (ev) => {
			if (ev.collectionGuid === this.getGuid() && ev.json) {
				const prevIncludeCode = this._settings.includeCodeBlocks;
				this._settings = this._readSettings();
				if (prevIncludeCode !== this._settings.includeCodeBlocks && this._activeRecordGuid) {
					this._fullRecalc();
				} else {
					this._updateStatusBar();
				}
			}
		});

		on('reload', () => {
			this._settings = this._readSettings();
			this._rebuildUserCache();
			this._refreshFromActivePanel(true);
		});
	}

	async _refreshFromActivePanel(forceRecalc = false) {
		if (this._unloaded) return;
		const panel = this.ui.getActivePanel();
		const panelEl = panel && typeof panel.getElement === 'function' ? panel.getElement() : null;
		const record = panel ? panel.getActiveRecord() : null;
		const guid = record ? record.guid : null;

		if (guid) {
			this._attachPanelObserver(
				panelEl || (typeof document !== 'undefined' && document.body ? document.body : null)
			);
		} else {
			this._disconnectPanelObserver();
		}

		if (guid !== this._activeRecordGuid || forceRecalc) {
			this._activeRecordGuid = guid;
			this._selectionStats = null;
			this._clearLiveOverlays();
			await this._fullRecalc();
		} else {
			this._updateSelectionStats();
			this._updateStatusBar();
		}
	}

	async _fullRecalc() {
		if (this._unloaded) return;
		if (this._recalcInProgress) {
			this._recalcDirty = true;
			return;
		}
		this._recalcInProgress = true;
		this._recalcDirty = false;

		this._totalWords = 0;
		this._totalCharacters = 0;
		this._totalCharactersNoSpaces = 0;
		this._totalSentences = 0;
		this._totalLines = 0;
		if (!this._byLineGuid) {
			this._byLineGuid = new Map();
		} else {
			this._byLineGuid.clear();
		}
		this._clearLiveOverlays();

		try {
			const panel = this.ui.getActivePanel();
			const panelEl = panel && typeof panel.getElement === 'function' ? panel.getElement() : null;
			const record = panel ? panel.getActiveRecord() : null;
			if (!record || record.guid !== this._activeRecordGuid) {
				this._activeRecordGuid = record ? record.guid : null;
				this._activeRecordName = record ? record.getName() || '' : '';
				this._titleStats = computeTextStats(this._activeRecordName);
				if (!this._activeRecordGuid) {
					this._disconnectPanelObserver();
					this._updateStatusBar();
					return;
				}
			}

			this._attachPanelObserver(
				panelEl || (typeof document !== 'undefined' && document.body ? document.body : null)
			);

			const targetRecord = record;
			const targetGuid = targetRecord.guid;
			this._activeRecordName = targetRecord.getName() || '';
			this._titleStats = computeTextStats(this._activeRecordName);

			const items = await targetRecord.getLineItems();
			if (this._unloaded || targetGuid !== this._activeRecordGuid) return;

			// Track code block containers so descendant lines inherit isCodeLine
			const codeBlockGuids = new Set();
			for (const item of items) {
				const isCodeBlock =
					item.type === 'block' &&
					typeof item.getHighlightLanguage === 'function' &&
					Boolean(item.getHighlightLanguage());
				if (isCodeBlock) {
					codeBlockGuids.add(item.guid);
				}
			}

			const parentByGuid = new Map();
			for (const item of items) {
				if (item && item.guid) {
					parentByGuid.set(item.guid, item.parent_guid || null);
				}
			}

			const isInsideCodeBlock = (item) => {
				let cur = item.parent_guid;
				const visited = new Set();
				while (cur && !visited.has(cur)) {
					if (codeBlockGuids.has(cur)) return true;
					visited.add(cur);
					cur = parentByGuid.get(cur) || null;
				}
				return false;
			};

			const resolvers = this._getSegmentResolvers();

			for (const item of items) {
				if (!item || !item.guid) continue;
				const countable = isCountableLineType(item.type);
				const isCodeBlock = codeBlockGuids.has(item.guid);
				const isCodeLine = isInsideCodeBlock(item);

				if (!countable) {
					this._byLineGuid.set(item.guid, {
						words: 0,
						characters: 0,
						charactersNoSpaces: 0,
						sentences: 0,
						lines: 0,
						isCodeBlock,
						isCodeLine
					});
					continue;
				}

				const shouldCount = this._settings.includeCodeBlocks || (!isCodeBlock && !isCodeLine);
				const text = shouldCount ? extractTextFromSegments(item.segments, resolvers) : '';
				const stats = shouldCount
					? computeTextStats(text)
					: { words: 0, characters: 0, charactersNoSpaces: 0, sentences: 0 };

				const entry = {
					words: stats.words,
					characters: stats.characters,
					charactersNoSpaces: stats.charactersNoSpaces,
					sentences: stats.sentences,
					lines: shouldCount ? 1 : 0,
					isCodeBlock,
					isCodeLine
				};

				this._byLineGuid.set(item.guid, entry);
				this._totalWords += entry.words;
				this._totalCharacters += entry.characters;
				this._totalCharactersNoSpaces += entry.charactersNoSpaces;
				this._totalSentences += entry.sentences;
				this._totalLines += entry.lines;
			}
		} finally {
			this._recalcInProgress = false;
		}

		if (this._unloaded) return;
		this._updateSelectionStats();
		this._updateStatusBar();

		if (this._recalcDirty) {
			await this._fullRecalc();
		}
	}

	_scheduleSelectionUpdate() {
		if (this._unloaded) return;
		if (typeof requestAnimationFrame === 'function') {
			if (this._selectionRaf != null) return;
			this._selectionRaf = requestAnimationFrame(() => {
				this._selectionRaf = null;
				if (this._unloaded) return;
				if (this._updateSelectionStats()) {
					this._updateStatusBar();
				}
			});
			return;
		}
		if (this._selectionTimer != null) {
			clearTimeout(this._selectionTimer);
		}
		this._selectionTimer = setTimeout(() => {
			this._selectionTimer = null;
			if (this._unloaded) return;
			if (this._updateSelectionStats()) {
				this._updateStatusBar();
			}
		}, 16);
	}

	_updateSelectionStats() {
		const prev = this._selectionStats;

		if (!this._settings.countSelection || !this._activeRecordGuid) {
			this._selectionStats = null;
			return prev !== null;
		}

		const sel =
			typeof window !== 'undefined' && typeof window.getSelection === 'function'
				? window.getSelection()
				: null;

		if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
			this._selectionStats = null;
			return prev !== null;
		}

		const panel = this.ui.getActivePanel();
		const panelEl = panel && typeof panel.getElement === 'function' ? panel.getElement() : null;
		if (panelEl && sel.anchorNode && !panelEl.contains(sel.anchorNode)) {
			this._selectionStats = null;
			return prev !== null;
		}

		const selectedText = sel.toString();
		if (!selectedText || !selectedText.trim()) {
			this._selectionStats = null;
			return prev !== null;
		}

		const next = computeTextStats(selectedText);
		const changed =
			!prev ||
			prev.words !== next.words ||
			prev.characters !== next.characters ||
			prev.charactersNoSpaces !== next.charactersNoSpaces ||
			prev.sentences !== next.sentences;

		this._selectionStats = next;
		return changed;
	}

	_getNoteTotals() {
		const includeTitle = this._settings.includeTitle;
		let liveWords = 0;
		let liveChars = 0;
		let liveCharsNoSpaces = 0;
		let liveSentences = 0;

		if (this._liveByElement && this._liveByElement.size > 0) {
			for (const [el, entry] of this._liveByElement.entries()) {
				if (el && el.isConnected === false) continue;
				liveWords += entry.liveStats.words - entry.baseStats.words;
				liveChars += entry.liveStats.characters - entry.baseStats.characters;
				liveCharsNoSpaces +=
					entry.liveStats.charactersNoSpaces - entry.baseStats.charactersNoSpaces;
				liveSentences += entry.liveStats.sentences - entry.baseStats.sentences;
			}
		} else if (this._optimisticDelta) {
			liveWords += this._optimisticDelta.words;
			liveChars += this._optimisticDelta.characters;
			liveCharsNoSpaces += this._optimisticDelta.charactersNoSpaces;
		}

		return {
			words: Math.max(
				0,
				this._totalWords + liveWords + (includeTitle ? this._titleStats.words : 0)
			),
			characters: Math.max(
				0,
				this._totalCharacters + liveChars + (includeTitle ? this._titleStats.characters : 0)
			),
			charactersNoSpaces: Math.max(
				0,
				this._totalCharactersNoSpaces +
					liveCharsNoSpaces +
					(includeTitle ? this._titleStats.charactersNoSpaces : 0)
			),
			sentences: Math.max(
				0,
				this._totalSentences + liveSentences + (includeTitle ? this._titleStats.sentences : 0)
			),
			lines: Math.max(0, this._totalLines)
		};
	}

	_formatStatusLabel(totals, selection) {
		const s = this._settings;
		const loc = s.numberLocale;
		const totalChars = s.excludeSpaces ? totals.charactersNoSpaces : totals.characters;
		const selChars = selection
			? s.excludeSpaces
				? selection.charactersNoSpaces
				: selection.characters
			: 0;

		const fmt = (n) => formatNumber(n, loc);

		if (selection) {
			switch (s.displayMode) {
				case 'compact':
					return `${fmt(selection.words)}/${fmt(totals.words)}w · ${fmt(selChars)}/${fmt(totalChars)}c`;
				case 'words_only':
					return `${fmt(selection.words)} / ${fmt(totals.words)} ${pluralize(totals.words, 'word', 'words')}`;
				case 'chars_only':
					return `${fmt(selChars)} / ${fmt(totalChars)} ${pluralize(totalChars, 'character', 'characters')}`;
				case 'reading_time':
					return `${fmt(selection.words)}/${fmt(totals.words)} words · ${fmt(selChars)}/${fmt(totalChars)} chars · ${formatReadingTime(selection.words, s.wordsPerMinute)}`;
				case 'detailed':
					return `${fmt(selection.words)}/${fmt(totals.words)} words · ${fmt(selChars)}/${fmt(totalChars)} chars · ${fmt(selection.sentences)} ${pluralize(selection.sentences, 'sentence', 'sentences')}`;
				case 'words_chars':
				default:
					return `${fmt(selection.words)} / ${fmt(totals.words)} ${pluralize(totals.words, 'word', 'words')} · ${fmt(selChars)} / ${fmt(totalChars)} ${pluralize(totalChars, 'char', 'chars')}`;
			}
		}

		switch (s.displayMode) {
			case 'compact':
				return `${fmt(totals.words)}w · ${fmt(totalChars)}c`;
			case 'words_only':
				return `${fmt(totals.words)} ${pluralize(totals.words, 'word', 'words')}`;
			case 'chars_only':
				return `${fmt(totalChars)} ${pluralize(totalChars, 'character', 'characters')}`;
			case 'reading_time':
				return `${fmt(totals.words)} ${pluralize(totals.words, 'word', 'words')} · ${fmt(totalChars)} ${pluralize(totalChars, 'char', 'chars')} · ${formatReadingTime(totals.words, s.wordsPerMinute)}`;
			case 'detailed':
				return `${fmt(totals.words)} ${pluralize(totals.words, 'word', 'words')} · ${fmt(totalChars)} ${pluralize(totalChars, 'char', 'chars')} · ${fmt(totals.sentences)} ${pluralize(totals.sentences, 'sentence', 'sentences')} · ${fmt(totals.lines)} ${pluralize(totals.lines, 'line', 'lines')}`;
			case 'words_chars':
			default:
				return `${fmt(totals.words)} ${pluralize(totals.words, 'word', 'words')} · ${fmt(totalChars)} ${pluralize(totalChars, 'character', 'characters')}`;
		}
	}

	_formatTooltip(totals, selection) {
		const s = this._settings;
		const fmt = (n) => formatNumber(n, s.numberLocale);
		const readingTime = formatReadingTime(totals.words, s.wordsPerMinute);
		const pages = formatPageCount(totals.words, s.wordsPerPage);
		const noteSummary = `${fmt(totals.words)} ${pluralize(totals.words, 'word', 'words')} · ${fmt(totals.characters)} chars (${fmt(totals.charactersNoSpaces)} no spaces) · ${fmt(totals.sentences)} ${pluralize(totals.sentences, 'sentence', 'sentences')} · ${fmt(totals.lines)} ${pluralize(totals.lines, 'line', 'lines')} · ${readingTime} · ~${pages} ${pages === '1.0' ? 'page' : 'pages'}`;

		if (selection) {
			const selSummary = `Selection: ${fmt(selection.words)} ${pluralize(selection.words, 'word', 'words')}, ${fmt(selection.characters)} chars (${fmt(selection.charactersNoSpaces)} no spaces)`;
			return `${selSummary}\nNote: ${noteSummary}\nClick for details & display options`;
		}
		return `${noteSummary}\nClick for details & display options`;
	}

	_scheduleTooltipRefresh() {
		if (this._tooltipTimer != null) {
			clearTimeout(this._tooltipTimer);
		}
		this._tooltipTimer = setTimeout(() => {
			this._tooltipTimer = null;
			if (this._unloaded || !this._statusBarItem || !this._activeRecordGuid) return;
			const tooltip = this._formatTooltip(this._getNoteTotals(), this._selectionStats);
			if (this._lastRenderedTooltip !== tooltip) {
				this._statusBarItem.setTooltip(tooltip);
				this._lastRenderedTooltip = tooltip;
			}
		}, TOOLTIP_IDLE_DELAY_MS);
	}

	_updateStatusBar(fastLabelOnly = false) {
		if (!this._statusBarItem || this._unloaded) return;

		if (!this._activeRecordGuid) {
			if (this._settings.hideWhenNoNote) {
				if (this._lastVisible !== false) {
					this._statusBarItem.hide();
					this._lastVisible = false;
				}
			} else {
				if (this._lastVisible !== true) {
					this._statusBarItem.show();
					this._lastVisible = true;
				}
				const emptyLabel = '—';
				const emptyTip = 'Open a note to see word and character counts — Click for options';
				if (this._lastRenderedLabel !== emptyLabel) {
					this._statusBarItem.setLabel(emptyLabel);
					this._lastRenderedLabel = emptyLabel;
				}
				if (this._lastRenderedTooltip !== emptyTip) {
					this._statusBarItem.setTooltip(emptyTip);
					this._lastRenderedTooltip = emptyTip;
				}
			}
			return;
		}

		if (this._lastVisible !== true) {
			this._statusBarItem.show();
			this._lastVisible = true;
		}

		const totals = this._getNoteTotals();
		const selection = this._selectionStats;
		const label = this._formatStatusLabel(totals, selection);

		if (this._lastRenderedLabel !== label) {
			this._statusBarItem.setLabel(label);
			this._lastRenderedLabel = label;
		}

		if (fastLabelOnly) {
			this._scheduleTooltipRefresh();
			return;
		}

		const tooltip = this._formatTooltip(totals, selection);
		if (this._lastRenderedTooltip !== tooltip) {
			this._statusBarItem.setTooltip(tooltip);
			this._lastRenderedTooltip = tooltip;
		}
	}

	_handleStatusBarClick() {
		if (this._unloaded || !this._statusBarItem) return;

		// Clean up any previous dropdown instance before opening a fresh one
		if (this._activeDropdown) {
			try {
				this._activeDropdown.destroy();
			} catch {
				// Ignore if already dismissed
			}
			this._activeDropdown = null;
		}

		const anchorEl = this._statusBarItem.getElement();
		if (!anchorEl) {
			this._showDetailedStats();
			return;
		}

		const s = this._settings;
		const options = [
			{
				label: 'Show Detailed Statistics',
				icon: 'ti-chart-bar',
				onSelected: () => {
					this._activeDropdown = null;
					this._showDetailedStats();
				}
			},
			...DISPLAY_MODES.map((mode) => ({
				label: `${s.displayMode === mode.id ? '✓ ' : '   '}Format: ${mode.label}`,
				icon: 'ti-eye',
				onSelected: () => {
					this._activeDropdown = null;
					this._updateSetting('displayMode', mode.id);
				}
			})),
			{
				label: `${s.countSelection ? '✓ ' : '   '}Count Selected Text`,
				icon: 'ti-cursor-text',
				onSelected: () => {
					this._activeDropdown = null;
					this._updateSetting('countSelection', !s.countSelection);
				}
			},
			{
				label: `${s.excludeSpaces ? '✓ ' : '   '}Exclude Spaces in Char Count`,
				icon: 'ti-space',
				onSelected: () => {
					this._activeDropdown = null;
					this._updateSetting('excludeSpaces', !s.excludeSpaces);
				}
			},
			{
				label: `${s.includeTitle ? '✓ ' : '   '}Include Note Title`,
				icon: 'ti-heading',
				onSelected: () => {
					this._activeDropdown = null;
					this._updateSetting('includeTitle', !s.includeTitle);
				}
			},
			{
				label: `${s.includeCodeBlocks ? '✓ ' : '   '}Include Code Blocks`,
				icon: 'ti-code',
				onSelected: () => {
					this._activeDropdown = null;
					this._updateSetting('includeCodeBlocks', !s.includeCodeBlocks);
				}
			},
			{
				label: `${s.hideWhenNoNote ? '✓ ' : '   '}Hide When No Note Open`,
				icon: 'ti-eye-off',
				onSelected: () => {
					this._activeDropdown = null;
					this._updateSetting('hideWhenNoNote', !s.hideWhenNoNote);
				}
			}
		];

		this._activeDropdown = this.ui.createDropdown({
			attachedTo: anchorEl,
			options,
			width: 280
		});
	}

	async _updateSetting(key, value) {
		const prevIncludeCode = this._settings.includeCodeBlocks;
		this._settings = { ...this._settings, [key]: value };

		if (key === 'countSelection' && !value) {
			this._selectionStats = null;
		}

		if (key === 'includeCodeBlocks' && prevIncludeCode !== value && this._activeRecordGuid) {
			await this._fullRecalc();
		} else {
			this._updateStatusBar();
		}

		await this._persistSettings();
	}

	async _cycleDisplayMode() {
		const idx = DISPLAY_MODES.findIndex((m) => m.id === this._settings.displayMode);
		const next = DISPLAY_MODES[(idx + 1) % DISPLAY_MODES.length];
		await this._updateSetting('displayMode', next.id);
		if (!this._unloaded) {
			this.ui.addToaster({
				title: 'Word Count Format',
				message: `Switched to: ${next.label}`,
				dismissible: true,
				autoDestroyTime: 2500
			});
		}
	}

	async _persistSettings() {
		try {
			const pluginHandle = this.data.getPluginByGuid(this.getGuid());
			if (!pluginHandle || typeof pluginHandle.saveConfiguration !== 'function') return;
			const cfg = this.getConfiguration();
			if (!cfg) return;
			const updatedCfg = {
				...cfg,
				custom: {
					...(cfg.custom && typeof cfg.custom === 'object' ? cfg.custom : {}),
					...this._settings
				}
			};
			await pluginHandle.saveConfiguration(updatedCfg);
		} catch {
			// Non-fatal: settings remain active for the current session even if read-only
		}
	}

	_showDetailedStats() {
		if (this._unloaded) return;

		if (this._activeToaster) {
			try {
				this._activeToaster.destroy();
			} catch {
				// Ignore
			}
			this._activeToaster = null;
		}

		if (!this._activeRecordGuid) {
			this._activeToaster = this.ui.addToaster({
				title: 'Word Count',
				message: 'No note is currently open in the active panel.',
				dismissible: true,
				autoDestroyTime: 3500
			});
			return;
		}

		const s = this._settings;
		const fmt = (n) => formatNumber(n, s.numberLocale);
		const esc = (str) => this.ui.htmlEscape(String(str));
		const totals = this._getNoteTotals();
		const selection = this._selectionStats;
		const readingTime = formatReadingTime(totals.words, s.wordsPerMinute);
		const pages = formatPageCount(totals.words, s.wordsPerPage);
		const noteTitle = this._activeRecordName || 'Untitled Note';

		const row = (label, value) =>
			`<div class="twc-stats-label">${esc(label)}</div><div class="twc-stats-value">${esc(value)}</div>`;

		let html = `<div class="twc-stats-grid">`;
		html += row('Words', fmt(totals.words));
		html += row('Characters (with spaces)', fmt(totals.characters));
		html += row('Characters (no spaces)', fmt(totals.charactersNoSpaces));
		html += row('Sentences', fmt(totals.sentences));
		html += row('Lines', fmt(totals.lines));
		html += row('Reading time', `${readingTime} (${fmt(s.wordsPerMinute)} wpm)`);
		html += row('Estimated pages', `${pages} (${fmt(s.wordsPerPage)} words/page)`);
		html += `</div>`;

		if (selection) {
			html += `<div class="twc-stats-section">`;
			html += `<div class="twc-stats-heading">Current Selection</div>`;
			html += `<div class="twc-stats-grid">`;
			html += row('Selected words', fmt(selection.words));
			html += row('Selected characters', fmt(selection.characters));
			html += row('Selected chars (no spaces)', fmt(selection.charactersNoSpaces));
			html += row('Selected sentences', fmt(selection.sentences));
			html += `</div></div>`;
		}

		const plainSummaryLines = [
			`Note: ${noteTitle}`,
			`Words: ${fmt(totals.words)}`,
			`Characters (with spaces): ${fmt(totals.characters)}`,
			`Characters (no spaces): ${fmt(totals.charactersNoSpaces)}`,
			`Sentences: ${fmt(totals.sentences)}`,
			`Lines: ${fmt(totals.lines)}`,
			`Reading time: ${readingTime}`,
			`Estimated pages: ${pages}`
		];
		if (selection) {
			plainSummaryLines.push(
				`Selection: ${fmt(selection.words)} words, ${fmt(selection.characters)} chars (${fmt(selection.charactersNoSpaces)} no spaces)`
			);
		}
		const plainSummary = plainSummaryLines.join('\n');

		this._activeToaster = this.ui.addToaster({
			title: `Statistics — ${noteTitle}`,
			messageHTML: html,
			dismissible: true,
			primaryLabel: 'Copy Stats',
			onPrimary: () => {
				if (
					typeof navigator !== 'undefined' &&
					navigator.clipboard &&
					typeof navigator.clipboard.writeText === 'function'
				) {
					navigator.clipboard.writeText(plainSummary).catch(() => {});
				}
			}
		});
	}
}
