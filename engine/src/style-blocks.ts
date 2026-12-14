/**
 * Stylesheets embedded in a component file: the `<style>` blocks of an Astro
 * component.
 *
 * An `.astro` file is a stylesheet and a reference file at once. Its `<style>`
 * blocks are CSS the project wrote, and the part of it an agent is most likely
 * to improvise in, since every component carries one. Its markup is where the
 * classes those blocks style are used.
 *
 * Both readings keep the file's own coordinates. Everything a reading does not
 * want is overwritten with spaces, newlines kept, so a line and a column in what
 * the parser sees are the same line and column in the file. That is what lets
 * every downstream consumer — the findings, `loupe fix`, a suppression directive,
 * the editor's quick fix — work on the file as written, with no offset table to
 * get wrong.
 *
 * Bounded and literal on purpose: a tag scanner, not an HTML parser. The
 * frontmatter fence (`---` … `---` at the top) is JavaScript and is skipped. A
 * `<style>` written inside a string in a template expression is still read as a
 * block; that over-reads, which reports something nobody needs, rather than
 * under-reads, which would hide a finding.
 *
 * Design notes: docs/design/analysis.md#embedded-stylesheets
 */

/** File extensions whose `<style>` blocks are read as stylesheets. */
export const EMBEDDED_STYLE_EXT = /\.astro$/i;

/** Whether a path is a component file whose `<style>` blocks are its stylesheet. */
export const hasEmbeddedStyles = (path: string): boolean => EMBEDDED_STYLE_EXT.test(path);

/** One `<style>` block: where its CSS starts and ends, and the `lang` it declares, if any. */
export interface StyleBlock {
	/** Offset of the first character after the opening tag's `>`. */
	start: number;
	/** Offset of the `<` that opens the closing tag, or the end of the file when it never closes. */
	end: number;
	/** `lang="scss"` and the like, lowercased; absent for plain CSS. */
	lang?: string;
}

// `<style` followed by whitespace, `>` or `/`, so `<styles>` and `<style-guide>` are not blocks.
const OPEN = /<style(?=[\s>/])([^>]*)>/gi;
const CLOSE = /<\/style\s*>/gi;
const LANG = /\blang\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;

// The component script: `---` on the first line, closed by the next line that is `---`.
const FENCE = /^\uFEFF?\s*---[^\S\r\n]*\r?\n[\s\S]*?(?:^|\n)---[^\S\r\n]*(?=\r?\n|$)/;

/** Where the template starts: after the frontmatter fence, or 0 when there is none. */
export function templateStart(text: string): number {
	const fence = FENCE.exec(text);
	return fence ? fence[0].length : 0;
}

/** Every `<style>` block in `text`, in order. */
export function styleBlocks(text: string): StyleBlock[] {
	const out: StyleBlock[] = [];
	OPEN.lastIndex = templateStart(text);
	for (let open = OPEN.exec(text); open; open = OPEN.exec(text)) {
		const attrs = open[1] ?? '';
		// `<style />` is an empty element, not the start of a block.
		if (attrs.trimEnd().endsWith('/')) continue;
		const start = open.index + open[0].length;
		CLOSE.lastIndex = start;
		const close = CLOSE.exec(text);
		const end = close ? close.index : text.length;
		const lang = LANG.exec(attrs);
		const name = (lang?.[1] ?? lang?.[2] ?? lang?.[3])?.toLowerCase();
		out.push({ start, end, ...(name && name !== 'css' ? { lang: name } : {}) });
		if (!close) break;
		OPEN.lastIndex = close.index + close[0].length;
	}
	return out;
}

/** `text` with every character outside `keep` turned to a space, newlines and carriage returns kept. */
function blankOutside(text: string, keep: readonly { start: number; end: number }[]): string {
	let out = '';
	let at = 0;
	for (const { start, end } of keep) {
		out += blank(text.slice(at, start)) + text.slice(start, end);
		at = end;
	}
	return out + blank(text.slice(at));
}

const blank = (s: string): string => s.replace(/[^\r\n]/g, ' ');

/**
 * The file as its stylesheet: the CSS of every `<style>` block where it is, and
 * blank space everywhere else. A file with no block is all blank, which parses
 * to an empty stylesheet: nothing to check, and not an error.
 */
export function stylesOnly(text: string): string {
	return blankOutside(text, styleBlocks(text));
}

/**
 * The file as a reference: everything but the CSS inside its `<style>` blocks.
 * Without this, a block's own selectors would count as uses of the classes they
 * declare, and `css/dead-class` could never fire on an Astro component.
 */
export function withoutStyles(text: string): string {
	const blocks = styleBlocks(text);
	const keep: { start: number; end: number }[] = [];
	let at = 0;
	for (const b of blocks) {
		keep.push({ start: at, end: b.start });
		at = b.end;
	}
	keep.push({ start: at, end: text.length });
	return blankOutside(text, keep);
}

/**
 * The language a file's blocks are written in, as a stylesheet extension
 * (`.scss`), for the parser to be chosen by. The first block that names one
 * decides: one component mixing Sass and plain CSS blocks is not something
 * Astro's own tooling does either.
 */
export function embeddedSyntaxExt(text: string): string {
	const lang = styleBlocks(text).find((b) => b.lang)?.lang;
	return lang ? `.${lang}` : '.css';
}
