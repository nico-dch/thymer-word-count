/**
 * Thymer Word Count Plugin
 *
 * Displays live word and character counts for the active note (and current text
 * selection) in the bottom status bar. Inspired by Obsidian's Better Word Count.
 *
 * - Multilingual word counting (Latin, accented scripts, Cyrillic, Greek,
 *   Arabic, Hebrew, Korean Hangul, Chinese Hanzi, Japanese Hiragana/Katakana/Kanji)
 * - Fast O(1) incremental line-item delta updates with automatic fallback recalc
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
	const withoutLineBreaks = text.replace(/[\r\n]+/g, '');
	const characters = Array.from(withoutLineBreaks).length;
	const charactersNoSpaces = Array.from(withoutLineBreaks.replace(/\s+/g, '')).length;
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
 * Format an integer with optional locale grouping.
 * @param {number} n
 * @param {string} [locale]
 * @returns {string}
 */
function formatNumber(n, locale) {
	const safe = Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
	try {
		return locale ? safe.toLocaleString(locale) : safe.toLocaleString();
	} catch {
		return String(safe);
	}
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
	_onSelectionChange = null;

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

	/** @type {{ words: number, characters: number, charactersNoSpaces: number, sentences: number } | null} */
	_selectionStats = null;

	/** @type {Map<string, string>} */
	_userNameCache = new Map();

	_settings = normalizeSettings(null);

	onLoad() {
		this._unloaded = false;
		this._eventIds = [];
		this._commands = [];
		this._statusBarItem = null;
		this._activeDropdown = null;
		this._activeToaster = null;
		this._selectionTimer = null;

		this._activeRecordGuid = null;
		this._activeRecordName = '';
		this._titleStats = { words: 0, characters: 0, charactersNoSpaces: 0, sentences: 0 };

		this._totalWords = 0;
		this._totalCharacters = 0;
		this._totalCharactersNoSpaces = 0;
		this._totalSentences = 0;
		this._totalLines = 0;

		this._byLineGuid = new Map();
		this._recalcInProgress = false;
		this._recalcDirty = false;

		this._selectionStats = null;
		this._userNameCache = new Map();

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

		this._onSelectionChange = () => this._scheduleSelectionUpdate();
		if (typeof document !== 'undefined' && document.addEventListener) {
			document.addEventListener('selectionchange', this._onSelectionChange);
		}

		this._registerEvents();
		this._refreshFromActivePanel();
	}

	onUnload() {
		this._unloaded = true;

		if (this._selectionTimer != null) {
			clearTimeout(this._selectionTimer);
			this._selectionTimer = null;
		}

		if (
			this._onSelectionChange &&
			typeof document !== 'undefined' &&
			document.removeEventListener
		) {
			document.removeEventListener('selectionchange', this._onSelectionChange);
			this._onSelectionChange = null;
		}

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

		if (this._byLineGuid) {
			this._byLineGuid.clear();
		}
		if (this._userNameCache) {
			this._userNameCache.clear();
		}
		this._selectionStats = null;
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
			if (!this._settings.includeCodeBlocks && ev.metaProperties) {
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
			const stats =
				shouldCount && segments
					? computeTextStats(extractTextFromSegments(segments, this._getSegmentResolvers()))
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
		const record = panel ? panel.getActiveRecord() : null;
		const guid = record ? record.guid : null;

		if (guid !== this._activeRecordGuid || forceRecalc) {
			this._activeRecordGuid = guid;
			this._selectionStats = null;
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

		try {
			const panel = this.ui.getActivePanel();
			const record = panel ? panel.getActiveRecord() : null;
			if (!record || record.guid !== this._activeRecordGuid) {
				this._activeRecordGuid = record ? record.guid : null;
				this._activeRecordName = record ? record.getName() || '' : '';
				this._titleStats = computeTextStats(this._activeRecordName);
				if (!this._activeRecordGuid) {
					this._updateStatusBar();
					return;
				}
			}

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
		if (this._selectionTimer !== null) {
			clearTimeout(this._selectionTimer);
		}
		this._selectionTimer = setTimeout(() => {
			this._selectionTimer = null;
			if (this._unloaded) return;
			const changed = this._updateSelectionStats();
			if (changed) {
				this._updateStatusBar();
			}
		}, 40);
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
		return {
			words: Math.max(0, this._totalWords + (includeTitle ? this._titleStats.words : 0)),
			characters: Math.max(
				0,
				this._totalCharacters + (includeTitle ? this._titleStats.characters : 0)
			),
			charactersNoSpaces: Math.max(
				0,
				this._totalCharactersNoSpaces +
					(includeTitle ? this._titleStats.charactersNoSpaces : 0)
			),
			sentences: Math.max(
				0,
				this._totalSentences + (includeTitle ? this._titleStats.sentences : 0)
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

	_updateStatusBar() {
		if (!this._statusBarItem || this._unloaded) return;

		if (!this._activeRecordGuid) {
			if (this._settings.hideWhenNoNote) {
				this._statusBarItem.hide();
			} else {
				this._statusBarItem.show();
				this._statusBarItem.setLabel('—');
				this._statusBarItem.setTooltip(
					'Open a note to see word and character counts — Click for options'
				);
			}
			return;
		}

		this._statusBarItem.show();
		const totals = this._getNoteTotals();
		const selection = this._selectionStats;
		this._statusBarItem.setLabel(this._formatStatusLabel(totals, selection));
		this._statusBarItem.setTooltip(this._formatTooltip(totals, selection));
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
