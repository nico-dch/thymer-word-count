# thymer-word-count

A global [Thymer](https://thymer.com/) plugin that displays live **word and character counts** for the active note — and for any **selected text** — in the bottom status bar.

Inspired by Obsidian's [Better Word Count](https://github.com/lukeleppan/better-word-count).

## Features

- **Live Bottom Status Bar Counter**: Shows word and character counts for the currently open note in Thymer's status bar, updating instantaneously via incremental line-item events (`O(1)` per keystroke).
- **Text Selection Counting**: Highlight text inside the active note to see selection counts alongside the note totals (e.g. `12 / 142 words · 68 / 824 chars`), just like Better Word Count.
- **Multilingual Support**: Accurately counts words across Latin, accented European scripts, Cyrillic, Greek, Arabic, Hebrew, Korean Hangul, Chinese Hanzi, and Japanese Hiragana/Katakana/Kanji (each CJK character counts as one word), while handling contractions (`don't`, `l’été`), hyphenated words (`well-known`), and formatted numbers (`1,234.56`).
- **Smart Thymer Segment Handling**: Joins styled spans (`bold`, `italic`, `code`) so inline formatting inside a word is never double-counted; resolves inline page references (`ref`), link titles (`linkobj`), and user mentions (`mention`); ignores non-text icon tokens (`icon`) and structural/pointer items.
- **Detailed Statistics & Hover Tooltip**: Hover the status bar item for a full summary, or click it to open a quick menu with display formats, toggles, and a detailed statistics view (words, characters with/without spaces, sentences, lines, estimated reading time, estimated pages, and **Copy Stats**).
- **Command Palette Actions**:
  - `Word Count: Show Note Statistics`
  - `Word Count: Cycle Display Format`

## Installation

### Option 1: Install from URL (Recommended)

1. In Thymer, open **Settings → Plugins → Manage Plugins → Global Plugins**.
2. Click **Add plugin → Install from URL**.
3. Paste the repository URL:
   ```text
   https://github.com/nico-dch/thymer-word-count
   ```
4. Review the manifest (`thymer-plugin.json`) and click **Install**.

Updates can be installed anytime via **Check for updates** in Thymer's Plugins settings.

### Option 2: Manual Paste-in

1. In Thymer, open **Settings → Plugins → Manage Plugins → Global Plugins → Add plugin → Create a plugin**.
2. Paste the contents of [`plugin.json`](plugin.json) into the **Configuration** tab.
3. Paste the contents of [`plugin.js`](plugin.js) into the **Custom Code** tab.
4. Click **Preview**, then **Save**.

## Configuration

All preferences can be toggled directly by clicking the status bar item, or edited under `"custom"` in `plugin.json`:

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `displayMode` | `string` | `"words_chars"` | Status bar format: `"words_chars"`, `"compact"`, `"words_only"`, `"chars_only"`, `"reading_time"`, or `"detailed"`. |
| `countSelection` | `boolean` | `true` | Show counts for highlighted text inside the active note panel. |
| `excludeSpaces` | `boolean` | `false` | Exclude whitespace from the status bar character count. |
| `includeTitle` | `boolean` | `false` | Include the note's title in word, character, and sentence counts. |
| `includeCodeBlocks` | `boolean` | `true` | Include text inside syntax-highlighted code blocks. |
| `hideWhenNoNote` | `boolean` | `false` | Hide the status bar item instead of displaying `—` when no note is open. |
| `wordsPerMinute` | `number` | `225` | Reading speed used to estimate reading time. |
| `wordsPerPage` | `number` | `300` | Words per page used to estimate page count. |
| `numberLocale` | `string` | `""` | Optional BCP 47 locale for number formatting (e.g. `"en-US"`, `"fr-FR"`). Empty uses system locale. |

## Development & Testing

No build step or external dependencies are required — `plugin.js` is self-contained ES2022 ready for both `Install from URL` and manual paste-in.

Run the syntax check and test suite with Node.js (v18+):

```bash
npm run check
npm test
```

## Credits

- Inspired by [Better Word Count](https://github.com/lukeleppan/better-word-count) by Luke Leppan.
- Built with the [Thymer Plugin SDK](https://github.com/thymerapp/thymer-plugin-sdk) conventions.

## License

[MIT](LICENSE)
