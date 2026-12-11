import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PLUGIN_JS = fs.readFileSync(path.join(ROOT, 'plugin.js'), 'utf8');
const PLUGIN_JSON = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8'));
const THYMER_MANIFEST = JSON.parse(
	fs.readFileSync(path.join(ROOT, 'thymer-plugin.json'), 'utf8')
);

function createTestHarness(initialCustom = {}) {
	const eventListeners = new Map();
	let nextEventId = 1;

	const statusBarCalls = [];
	const commands = [];
	const toasters = [];
	const dropdowns = [];
	const injectedCss = [];
	const savedConfigs = [];

	const docListeners = new Map();
	const winListeners = new Map();
	const observers = [];
	const panelNode = { id: 'panel-root', nodeType: 1, tagName: 'DIV', className: 'panel cursor-text', childNodes: [] };
	const insideNode = { id: 'editor-text', nodeType: 1, tagName: 'DIV', className: 'multi-line', parentElement: panelNode, childNodes: [] };
	const outsideNode = { id: 'sidebar-text', nodeType: 1, tagName: 'DIV', parentElement: null, childNodes: [] };
	panelNode.contains = (node) => node === panelNode || node === insideNode;

	class MockMutationObserver {
		constructor(callback) {
			this.callback = callback;
			this.target = null;
			this.disconnected = false;
			observers.push(this);
		}
		observe(target, options) {
			this.target = target;
			this.options = options;
			this.disconnected = false;
		}
		disconnect() {
			this.disconnected = true;
		}
		trigger(mutations) {
			if (!this.disconnected) {
				this.callback(mutations, this);
			}
		}
	}

	let currentSelection = {
		isCollapsed: true,
		rangeCount: 0,
		anchorNode: null,
		toString: () => ''
	};

	const recordsByGuid = new Map();
	const users = [{ guid: 'user-1', getDisplayName: () => 'Alice Smith' }];
	let activeRecord = null;

	const statusBarElement = { id: 'status-bar-el' };
	const statusBarHandle = {
		label: '',
		tooltip: '',
		icon: '',
		visible: true,
		removed: false,
		onClick: null,
		setLabel(v) {
			this.label = v;
		},
		setHtmlLabel(v) {
			this.htmlLabel = v;
		},
		setIcon(v) {
			this.icon = v;
		},
		setTooltip(v) {
			this.tooltip = v;
		},
		hide() {
			this.visible = false;
		},
		show() {
			this.visible = true;
		},
		getElement() {
			return statusBarElement;
		},
		remove() {
			this.removed = true;
		}
	};

	let pluginConfig = {
		...PLUGIN_JSON,
		custom: { ...PLUGIN_JSON.custom, numberLocale: 'en-US', ...initialCustom }
	};

	const pluginHandle = {
		async saveConfiguration(cfg) {
			pluginConfig = cfg;
			savedConfigs.push(cfg);
			return true;
		}
	};

	class MockAppPlugin {
		constructor() {
			this.ui = {
				injectCSS: (css) => injectedCss.push(css),
				htmlEscape: (s) =>
					String(s)
						.replace(/&/g, '&amp;')
						.replace(/</g, '&lt;')
						.replace(/>/g, '&gt;')
						.replace(/"/g, '&quot;')
						.replace(/'/g, '&#39;'),
				addStatusBarItem: (opts) => {
					statusBarHandle.label = opts.label || '';
					statusBarHandle.icon = opts.icon || '';
					statusBarHandle.tooltip = opts.tooltip || '';
					statusBarHandle.onClick = opts.onClick || null;
					statusBarCalls.push(opts);
					return statusBarHandle;
				},
				addCommandPaletteCommand: (opts) => {
					const handle = { ...opts, removed: false, remove() { this.removed = true; } };
					commands.push(handle);
					return handle;
				},
				createDropdown: (opts) => {
					const handle = { ...opts, destroyed: false, destroy() { this.destroyed = true; } };
					dropdowns.push(handle);
					return handle;
				},
				addToaster: (opts) => {
					const handle = { ...opts, destroyed: false, destroy() { this.destroyed = true; } };
					toasters.push(handle);
					return handle;
				},
				getActivePanel: () => ({
					getActiveRecord: () => activeRecord,
					getElement: () => panelNode
				})
			};

			this.events = {
				on: (name, cb) => {
					const id = `ev-${nextEventId++}`;
					eventListeners.set(id, { name, cb });
					return id;
				},
				off: (id) => {
					eventListeners.delete(id);
				}
			};

			this.data = {
				getRecord: (guid) => recordsByGuid.get(guid) || null,
				getActiveUsers: () => users,
				getPluginByGuid: (guid) => (guid === 'plugin-guid' ? pluginHandle : null)
			};
		}

		getGuid() {
			return 'plugin-guid';
		}

		getConfiguration() {
			return pluginConfig;
		}
	}

	const sandbox = {
		AppPlugin: MockAppPlugin,
		MutationObserver: MockMutationObserver,
		setTimeout,
		clearTimeout,
		document: {
			addEventListener: (name, fn) => {
				let list = docListeners.get(name);
				if (!list) {
					list = [];
					docListeners.set(name, list);
				}
				list.push(fn);
			},
			removeEventListener: (name, fn) => {
				const list = docListeners.get(name);
				if (!list) return;
				const idx = list.indexOf(fn);
				if (idx !== -1) list.splice(idx, 1);
				if (list.length === 0) docListeners.delete(name);
			}
		},
		window: {
			getSelection: () => currentSelection,
			addEventListener: (name, fn) => {
				let list = winListeners.get(name);
				if (!list) {
					list = [];
					winListeners.set(name, list);
				}
				list.push(fn);
			},
			removeEventListener: (name, fn) => {
				const list = winListeners.get(name);
				if (!list) return;
				const idx = list.indexOf(fn);
				if (idx !== -1) list.splice(idx, 1);
				if (list.length === 0) winListeners.delete(name);
			}
		},
		navigator: {
			clipboard: {
				copied: '',
				async writeText(text) {
					this.copied = text;
				}
			}
		}
	};

	function dispatchDocEvent(name, eventObj = {}) {
		const list = docListeners.get(name) || [];
		for (const fn of [...list]) {
			fn(eventObj);
		}
		const wList = winListeners.get(name) || [];
		for (const fn of [...wList]) {
			fn(eventObj);
		}
	}

	vm.createContext(sandbox);
	const exportsObj = vm.runInContext(
		`${PLUGIN_JS}\n;({ Plugin, countWords, countCharacters, countSentences, computeTextStats, extractTextFromSegments, formatReadingTime, formatPageCount, normalizeSettings });`,
		sandbox
	);

	function emit(eventName, payload = {}) {
		for (const { name, cb } of [...eventListeners.values()]) {
			if (name === eventName) {
				cb({ eventName, ...payload });
			}
		}
	}

	function setActiveRecord(rec) {
		activeRecord = rec;
		if (rec) recordsByGuid.set(rec.guid, rec);
	}

	function setSelection({ text, collapsed = false, inside = true }) {
		currentSelection = {
			isCollapsed: collapsed,
			rangeCount: collapsed ? 0 : 1,
			anchorNode: inside ? insideNode : outsideNode,
			toString: () => text
		};
	}

	function createRecord({ guid, name, items }) {
		return {
			guid,
			getName: () => name,
			getLineItems: async () => items
		};
	}

	return {
		...exportsObj,
		statusBarHandle,
		commands,
		toasters,
		dropdowns,
		injectedCss,
		savedConfigs,
		eventListeners,
		docListeners,
		winListeners,
		observers,
		panelNode,
		dispatchDocEvent,
		sandbox,
		emit,
		setActiveRecord,
		setSelection,
		createRecord,
		recordsByGuid
	};
}

test('manifests satisfy Thymer schema and size constraints', () => {
	assert.match(THYMER_MANIFEST.id, /^[a-z0-9._-]+$/);
	assert.equal(THYMER_MANIFEST.type, 'global');
	assert.match(THYMER_MANIFEST.version, /^\d+\.\d+\.\d+$/);
	assert.equal(THYMER_MANIFEST.files.config, 'plugin.json');
	assert.equal(THYMER_MANIFEST.files.js, 'plugin.js');

	assert.equal(PLUGIN_JSON.ver, 1);
	assert.equal(typeof PLUGIN_JSON.custom, 'object');
	assert.ok(!PLUGIN_JS.includes('\nimport ') && !PLUGIN_JS.startsWith('import '));
});

test('multilingual word, character, and sentence counting', () => {
	const { countWords, countCharacters, countSentences } = createTestHarness();

	assert.equal(countWords(''), 0);
	assert.equal(countWords('   --- ... !!! '), 0);
	assert.equal(countWords('Hello, world!'), 2);
	assert.equal(countWords("don't stop l’été well-known COVID-19"), 5);
	assert.equal(countWords('Price is 1,234.56 USD for 3D prints'), 7);

	// CJK: each character counts as 1 word; Korean Hangul is space-delimited
	assert.equal(countWords('日本語テスト'), 6);
	assert.equal(countWords('Hello 世界 42'), 4);
	assert.equal(countWords('안녕하세요 세계'), 2);

	// Cyrillic & Arabic
	assert.equal(countWords('Привет, мир!'), 2);
	assert.equal(countWords('مرحبا بالعالم'), 2);

	// Characters (including emoji surrogate pairs and excluding line breaks)
	assert.deepEqual(
		{ ...countCharacters('Hello world') },
		{ characters: 11, charactersNoSpaces: 10 }
	);
	assert.deepEqual(
		{ ...countCharacters('Hi 😀\nNext') },
		{ characters: 8, charactersNoSpaces: 7 }
	);

	// Sentences
	assert.equal(countSentences('Hello world'), 1);
	assert.equal(countSentences('Hello! How are you? Pi is 3.14.'), 3);
	assert.equal(countSentences('こんにちは。元気ですか？'), 2);
	assert.equal(countSentences('---'), 0);
});

test('segment extraction joins inline spans and resolves refs/mentions/linkobj', () => {
	const { extractTextFromSegments } = createTestHarness();
	const resolvers = {
		resolveRecordName: (guid) => (guid === 'rec-plan' ? 'Project Plan' : ''),
		resolveUserName: (guid) => (guid === 'user-1' ? 'Alice Smith' : '')
	};

	const segments = [
		{ type: 'bold', text: 'Un' },
		{ type: 'text', text: 'believable ' },
		{ type: 'icon', text: 'ti-star' },
		{ type: 'linkobj', text: { link: 'https://thymer.com', title: 'Thymer Docs' } },
		{ type: 'text', text: ' see ' },
		{ type: 'ref', text: { guid: 'rec-plan' } },
		{ type: 'text', text: ' with ' },
		{ type: 'mention', text: 'user-1' }
	];

	const extracted = extractTextFromSegments(segments, resolvers);
	assert.equal(extracted, 'Unbelievable Thymer Docs see Project Plan with Alice Smith');
});

test('live incremental updates, code block exclusion, title inclusion, and cleanup', async () => {
	const h = createTestHarness();
	const rec = h.createRecord({
		guid: 'rec-1',
		name: 'My Note',
		items: [
			{
				guid: 'line-1',
				type: 'heading',
				parent_guid: null,
				segments: [{ type: 'text', text: 'Hello world.' }]
			},
			{
				guid: 'line-2',
				type: 'text',
				parent_guid: null,
				segments: [{ type: 'text', text: 'Second line here!' }]
			},
			{
				guid: 'line-ref',
				type: 'ref',
				parent_guid: null,
				segments: [{ type: 'text', text: 'Ignored pointer' }]
			},
			{
				guid: 'code-block',
				type: 'block',
				parent_guid: null,
				getHighlightLanguage: () => 'javascript',
				segments: []
			},
			{
				guid: 'code-line-1',
				type: 'text',
				parent_guid: 'code-block',
				segments: [{ type: 'text', text: 'const x = 1;' }]
			}
		]
	});

	h.setActiveRecord(rec);
	const plugin = new h.Plugin();
	plugin.onLoad();
	await new Promise((r) => setTimeout(r, 10));

	// line-1: 2 words, 12 chars; line-2: 3 words, 17 chars; code-line-1: 3 words ('const','x','1'), 12 chars => 8 words, 41 chars
	assert.equal(h.statusBarHandle.label, '8 words · 41 characters');

	// Incremental lineitem.created + lineitem.updated
	h.emit('lineitem.created', {
		recordGuid: 'rec-1',
		lineItemGuid: 'line-3',
		parentGuid: null,
		type: 'text'
	});
	h.emit('lineitem.updated', {
		recordGuid: 'rec-1',
		lineItemGuid: 'line-3',
		hasSegments: () => true,
		getSegments: () => [{ type: 'text', text: 'More words' }]
	});
	assert.equal(h.statusBarHandle.label, '10 words · 51 characters');

	// Ignore events for other records
	h.emit('lineitem.updated', {
		recordGuid: 'rec-other',
		lineItemGuid: 'line-other',
		hasSegments: () => true,
		getSegments: () => [{ type: 'text', text: 'Should not count' }]
	});
	assert.equal(h.statusBarHandle.label, '10 words · 51 characters');

	// Incremental delete
	h.emit('lineitem.deleted', { recordGuid: 'rec-1', lineItemGuid: 'line-3' });
	assert.equal(h.statusBarHandle.label, '8 words · 41 characters');

	// Toggle includeCodeBlocks -> false (recalcs and drops code-line-1)
	await plugin._updateSetting('includeCodeBlocks', false);
	assert.equal(h.statusBarHandle.label, '5 words · 29 characters');
	assert.equal(h.savedConfigs.length, 1);

	// Toggle includeTitle -> true (+2 words, +7 chars from "My Note")
	await plugin._updateSetting('includeTitle', true);
	assert.equal(h.statusBarHandle.label, '7 words · 36 characters');

	// Selection inside active panel
	h.setSelection({ text: 'Hello world', collapsed: false, inside: true });
	h.dispatchDocEvent('selectionchange');
	await new Promise((r) => setTimeout(r, 40));
	assert.equal(h.statusBarHandle.label, '2 / 7 words · 11 / 36 chars');

	// Selection outside active panel should revert to full note count
	h.setSelection({ text: 'Sidebar text', collapsed: false, inside: false });
	h.dispatchDocEvent('selectionchange');
	await new Promise((r) => setTimeout(r, 40));
	assert.equal(h.statusBarHandle.label, '7 words · 36 characters');

	// Click status bar opens dropdown; clicking "Show Detailed Statistics" opens HTML-escaped toaster
	h.statusBarHandle.onClick();
	assert.equal(h.dropdowns.length, 1);
	h.dropdowns[0].options[0].onSelected();
	assert.equal(h.toasters.length, 1);
	assert.match(h.toasters[0].title, /My Note/);
	assert.match(h.toasters[0].messageHTML, /Characters \(with spaces\)/);

	// Switch to no active record
	h.setActiveRecord(null);
	h.emit('panel.closed');
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(h.statusBarHandle.label, '—');

	// Full cleanup on unload
	plugin.onUnload();
	assert.equal(h.eventListeners.size, 0);
	assert.equal(h.docListeners.size, 0);
	assert.equal(h.statusBarHandle.removed, true);
	assert.ok(h.commands.every((c) => c.removed));
	assert.equal(h.toasters[0].destroyed, true);
});

test('display modes, excludeSpaces, hideWhenNoNote, HTML escaping, and Copy Stats', async () => {
	const h = createTestHarness({ hideWhenNoNote: true });
	const plugin = new h.Plugin();
	plugin.onLoad();
	await new Promise((r) => setTimeout(r, 10));

	// Hidden when no note is open and hideWhenNoNote is true
	assert.equal(h.statusBarHandle.visible, false);

	let currentTitle = '<script>alert("xss")</script>';
	const rec = {
		guid: 'rec-2',
		getName: () => currentTitle,
		getLineItems: async () => [
			{
				guid: 'l1',
				type: 'text',
				parent_guid: null,
				segments: [{ type: 'text', text: 'One two three. Four five.' }]
			}
		]
	};
	h.setActiveRecord(rec);
	h.emit('panel.navigated');
	await new Promise((r) => setTimeout(r, 10));

	assert.equal(h.statusBarHandle.visible, true);
	assert.equal(h.statusBarHandle.label, '5 words · 25 characters');

	// excludeSpaces -> true (25 - 4 spaces = 21)
	await plugin._updateSetting('excludeSpaces', true);
	assert.equal(h.statusBarHandle.label, '5 words · 21 characters');

	// Compact mode
	await plugin._updateSetting('displayMode', 'compact');
	assert.equal(h.statusBarHandle.label, '5w · 21c');

	// Words only
	await plugin._updateSetting('displayMode', 'words_only');
	assert.equal(h.statusBarHandle.label, '5 words');

	// Chars only
	await plugin._updateSetting('displayMode', 'chars_only');
	assert.equal(h.statusBarHandle.label, '21 characters');

	// Reading time
	await plugin._updateSetting('displayMode', 'reading_time');
	assert.match(h.statusBarHandle.label, /^5 words · 21 chars · \d+ sec read$/);

	// Detailed
	await plugin._updateSetting('displayMode', 'detailed');
	assert.equal(h.statusBarHandle.label, '5 words · 21 chars · 2 sentences · 1 line');

	// Cycle command wraps back to words_chars
	await h.commands[1].onSelected();
	assert.equal(h.statusBarHandle.label, '5 words · 21 characters');

	// record.updated updates title stats when includeTitle is enabled
	await plugin._updateSetting('includeTitle', true);
	currentTitle = 'Clean Title';
	h.emit('record.updated', { recordGuid: 'rec-2' });
	assert.equal(h.statusBarHandle.label, '7 words · 31 characters');

	// HTML escaping in detailed stats toaster
	currentTitle = '<img src=x onerror=alert(1)>';
	h.emit('record.updated', { recordGuid: 'rec-2' });
	h.commands[0].onSelected();
	const lastToaster = h.toasters[h.toasters.length - 1];
	assert.ok(!lastToaster.messageHTML.includes('<img '));
	lastToaster.onPrimary();
	assert.match(h.sandbox.navigator.clipboard.copied, /Words:/);

	plugin.onUnload();
});

test('onUnload is safe when called before onLoad or multiple times', () => {
	const h = createTestHarness();
	const plugin = new h.Plugin();
	assert.doesNotThrow(() => plugin.onUnload());
	assert.doesNotThrow(() => plugin.onUnload());
});

test('instant live DOM updates while typing (GUID and fallback paths) and seamless reconciliation', async () => {
	const h = createTestHarness();
	const rec = h.createRecord({
		guid: 'rec-live',
		name: 'Live Typing',
		items: [
			{
				guid: 'line-guid-1',
				type: 'text',
				parent_guid: null,
				segments: [{ type: 'text', text: 'Hello' }]
			},
			{
				guid: 'line-guid-2',
				type: 'text',
				parent_guid: null,
				segments: [{ type: 'text', text: 'Alpha' }]
			}
		]
	});

	h.setActiveRecord(rec);
	const plugin = new h.Plugin();
	plugin.onLoad();
	await new Promise((r) => setTimeout(r, 10));

	assert.equal(h.statusBarHandle.label, '2 words · 10 characters');
	assert.equal(h.observers.length, 1);
	const observer = h.observers[0];

	// 1. GUID-matched line element inside cursor-text + multi-line wrapper updates SYNCHRONOUSLY (0ms)
	const wrapperEl = {
		nodeType: 1,
		tagName: 'DIV',
		className: 'editor-body cursor-text multi-line has-placeholder',
		parentElement: h.panelNode,
		isConnected: true,
		getAttribute: () => null,
		childNodes: []
	};
	const textNode1 = { nodeType: 3, nodeValue: 'Hello world\u200B' };
	const caretNode = {
		nodeType: 1,
		tagName: 'DIV',
		className: 'listview-caret-self',
		childNodes: [{ nodeType: 3, nodeValue: '60 wpm' }]
	};
	const lineEl1 = {
		nodeType: 1,
		tagName: 'DIV',
		className: 'listview-line',
		parentElement: wrapperEl,
		isConnected: true,
		getAttribute: (a) => (a === 'data-guid' ? 'line-guid-1' : null),
		childNodes: [textNode1, caretNode]
	};
	textNode1.parentElement = lineEl1;
	caretNode.parentElement = lineEl1;

	// Mutation WITHOUT a typing event should be ignored
	observer.trigger([{ type: 'characterData', target: textNode1, oldValue: 'Hello' }]);
	assert.equal(h.statusBarHandle.label, '2 words · 10 characters');

	// Now simulate typing a character (keydown arms the live window) -> updates SYNCHRONOUSLY (0ms, no await!)
	h.dispatchDocEvent('keydown', { key: 'd' });
	observer.trigger([{ type: 'characterData', target: textNode1, oldValue: 'Hello' }]);
	// "Hello world" (2 words, 11 chars, zero-width stripped, caret text ignored) + "Alpha" (1 word, 5 chars) = 3 words, 16 chars
	assert.equal(h.statusBarHandle.label, '3 words · 16 characters');

	// Caret-only mutation should NOT alter counts
	observer.trigger([
		{
			type: 'childList',
			target: lineEl1,
			addedNodes: [caretNode],
			removedNodes: []
		}
	]);
	assert.equal(h.statusBarHandle.label, '3 words · 16 characters');

	// Authoritative lineitem.updated arrives later -> seamless handoff with zero jump
	h.emit('lineitem.updated', {
		recordGuid: 'rec-live',
		lineItemGuid: 'line-guid-1',
		hasSegments: () => true,
		getSegments: () => [{ type: 'text', text: 'Hello world' }]
	});
	assert.equal(h.statusBarHandle.label, '3 words · 16 characters');

	// 2. Fallback path (no data-guid attribute on DOM element) -> synchronous 0ms update
	const textNode2 = { nodeType: 3, nodeValue: 'Alpha beta' };
	const lineEl2 = {
		nodeType: 1,
		tagName: 'DIV',
		className: 'editor-line',
		parentElement: wrapperEl,
		isConnected: true,
		getAttribute: () => null,
		childNodes: [textNode2]
	};
	textNode2.parentElement = lineEl2;

	h.dispatchDocEvent('input');
	observer.trigger([{ type: 'characterData', target: textNode2, oldValue: 'Alpha' }]);
	// +1 word, +5 chars => 4 words, 21 chars immediately
	assert.equal(h.statusBarHandle.label, '4 words · 21 characters');

	// Second keystroke on same fallback block before commit
	textNode2.nodeValue = 'Alpha beta!';
	h.dispatchDocEvent('input');
	observer.trigger([{ type: 'characterData', target: textNode2, oldValue: 'Alpha beta' }]);
	assert.equal(h.statusBarHandle.label, '4 words · 22 characters');

	// Commit arrives -> reconciles cleanly with zero drift
	h.emit('lineitem.updated', {
		recordGuid: 'rec-live',
		lineItemGuid: 'line-guid-2',
		hasSegments: () => true,
		getSegments: () => [{ type: 'text', text: 'Alpha beta!' }]
	});
	assert.equal(h.statusBarHandle.label, '4 words · 22 characters');

	// 3. Optimistic per-character fallback when NO DOM mutation occurs (e.g. typing mid-word before commit)
	// Also verifies keydown + beforeinput for same key does NOT double-count!
	h.dispatchDocEvent('keydown', { key: ' ' });
	h.dispatchDocEvent('beforeinput', { type: 'beforeinput', inputType: 'insertText', data: ' ' });
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(h.statusBarHandle.label, '4 words · 23 characters');

	h.dispatchDocEvent('keydown', { key: 'h' });
	h.dispatchDocEvent('beforeinput', { type: 'beforeinput', inputType: 'insertText', data: 'h' });
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(h.statusBarHandle.label, '5 words · 24 characters');

	h.dispatchDocEvent('keydown', { key: 'i' });
	h.dispatchDocEvent('beforeinput', { type: 'beforeinput', inputType: 'insertText', data: 'i' });
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(h.statusBarHandle.label, '5 words · 25 characters');

	// Backspace reverses the last optimistic character cleanly
	h.dispatchDocEvent('keydown', { key: 'Backspace' });
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(h.statusBarHandle.label, '5 words · 24 characters');

	// Typing inside an <input> (e.g. command palette / search box) is ignored
	const searchInput = { nodeType: 1, tagName: 'INPUT', className: 'cmdpal-input' };
	h.dispatchDocEvent('keydown', { key: 'z', target: searchInput });
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(h.statusBarHandle.label, '5 words · 24 characters');

	// Commit arrives for "Alpha beta! h" -> snaps to authoritative count with zero drift
	h.emit('lineitem.updated', {
		recordGuid: 'rec-live',
		lineItemGuid: 'line-guid-2',
		hasSegments: () => true,
		getSegments: () => [{ type: 'text', text: 'Alpha beta! h' }]
	});
	assert.equal(h.statusBarHandle.label, '5 words · 24 characters');

	// Unload disconnects observer and removes all document + window listeners
	plugin.onUnload();
	assert.equal(observer.disconnected, true);
	assert.equal(h.docListeners.size, 0);
	assert.equal(h.winListeners.size, 0);
});
