/**
 * The analyzer.
 *
 * Correlates the markup that binds a class to a component with the CSS that
 * styles that class — the rules no single-language linter can run. The index is
 * ALWAYS built repo-wide; `scope` only filters what gets *reported*.
 *
 * The machinery lives here: build the index, walk the three channels a
 * declaration can arrive by, scope and suppress, then name tokens, dedupe and
 * bound. What each rule decides lives in `checks/`, one file per rule or per
 * family of rules sharing one pass; a new rule is a new file there and a call
 * here. The catalog — severity, rank, title — is `rules.ts`.
 *
 * Design notes: docs/design/analysis.md
 *
 *   per declaration, first to claim it decides (`DECLARATIONS`):
 *     checks/typography/in-css.ts       typography/in-css
 *     checks/system/override.ts         system/override, and its whole-rule form
 *     checks/layout/margin.ts           layout/margin-on-child, layout/negative-margin
 *     checks/typography/untokenized.ts  typography/untokenized
 *     checks/layout/in-css.ts           layout/in-css
 *     checks/tokens/hardcoded-value.ts  tokens/hardcoded-value
 *   per element or rule:
 *     checks/system/inline-style.ts     system/inline-style
 *     checks/system/raw-element.ts      system/raw-element
 *     checks/css/dead-class.ts          css/dead-class
 *   over the whole index:
 *     checks/patterns/composites.ts     patterns/duplicate-, superseded-, unregistered-composite
 *     checks/system/currency.ts         system/locked-component, system/superseded-component
 *     delivery.ts                       a reachability note on those and system/raw-element
 *     checks/tokens/unknown-token.ts    tokens/unknown-token
 *     checks/tokens/misapplied-token.ts tokens/misapplied-token
 *     checks/tokens/undelivered.ts      tokens/undelivered, from the profile's delivery block
 *   run by the scanner, per JSX element (`markup.ts`):
 *     checks/detectors/*.ts             the pattern registry's detectors
 *
 * `stylesheet/unparsed` and `suppression/malformed` are the machinery reporting
 * on itself, and stay here; `patterns/judged-redirect` is `judge.ts`.
 */

import { readFileSync, realpathSync, statSync } from 'node:fs';
import { list } from 'postcss';
import type { Root } from 'postcss';
import { join, relative, sep } from 'node:path';
import { JUDGE_ONLY_RULES, RULES } from './rules.ts';
import { annotateReach, projectDependencies } from './delivery.ts';
import { TreeTooLarge, analyzeEntryBudget, byBytes, discover, toPosix } from './discover.ts';
import { under } from './paths.ts';
import { activeDelivery, activeProfiles } from './profiles.ts';
import { MuteLedger, makeSuppressionParser } from './suppressions.ts';
import { harvestPhpStems, harvestStems, harvestTokens } from './markup.ts';
import { blockClasses, blockName, isBlockManifest } from './blocks.ts';
import { embeddedSyntaxExt, hasEmbeddedStyles, stylesOnly, withoutStyles } from './style-blocks.ts';
import { syntaxFor } from './syntax.ts';
import { surfaceFor, surfacesRecorded } from './components.ts';
import { boundMessage, oneLine, parseMessageOf, parseReasonOf, snippet } from './text.ts';
import {
	addTokenDef,
	cssFilesUnder,
	declarationMessage,
	emptyTokenSet,
	harvestTokenDefs,
	planValue,
	readTokenSources,
	tokenDefsIn,
	tokensFor,
	tokenRefsIn,
} from './tokens.ts';
import { IndexCache, loadScan, storeScan } from './index-cache.ts';
import { scanMany } from './scan-pool.ts';
import type { ScanJob } from './scan-pool.ts';
import type { Lookup, RuleExtract, SheetExtract } from './index-cache.ts';
import {
	APPEARANCE_PROPS,
	GAP_PROPS,
	TYPE_PROPS,
	classesIn,
	deletableRule,
	isFlexDecl,
	isGridDecl,
	isHardcodedTokenValue,
	isLayoutDecl,
	isMarginProp,
	keyClassesIn,
	keySelector,
	keysBareElement,
	mediaQuery,
	ownDecls,
	ownLevel,
	resolvedSelectors,
	ruleIsGrid,
} from './styles.ts';
import { deadClasses } from './checks/css/dead-class.ts';
import type { DeclaredClass } from './checks/css/dead-class.ts';
import { layoutInCss } from './checks/layout/in-css.ts';
import { margin } from './checks/layout/margin.ts';
import { composites as compositeFindings } from './checks/patterns/composites.ts';
import { currency } from './checks/system/currency.ts';
import { inlineStyle } from './checks/system/inline-style.ts';
import { libraryOverride, systemOverride } from './checks/system/override.ts';
import { rawElements } from './checks/system/raw-element.ts';
import type { ClassDecl } from './checks/system/raw-element.ts';
import { hardcodedValue } from './checks/tokens/hardcoded-value.ts';
import { undelivered } from './checks/tokens/undelivered.ts';
import { unknownTokens as unknownTokenFindings } from './checks/tokens/unknown-token.ts';
import type { TokenRef } from './checks/tokens/unknown-token.ts';
import { misappliedTokens } from './checks/tokens/misapplied-token.ts';
import type { ScopedRef } from './checks/tokens/misapplied-token.ts';
import { fitOf, mergeScopes } from './scopes.ts';
import { typographyInCss } from './checks/typography/in-css.ts';
import { untokenizedType } from './checks/typography/untokenized.ts';
import type {
	AnalyzeResult,
	Binding,
	ClassCarrier,
	ClassifiedFinding,
	ClassifyContext,
	ComponentImport,
	Composite,
	Config,
	Control,
	CssInJsTemplate,
	Decl,
	Diagnostics,
	Directive,
	Finding,
	InlineStyleElement,
	ParseError,
	PatternRule,
	PendingFinding,
	RawElement,
	RuleHit,
	RuleId,
	ScanResult,
	StylingSurface,
	Suppressions,
	TokenSet,
} from './types.ts';

/** A path resolved through symlinks and case, or null when nothing is there. */
const realPath = (path: string): string | null => {
	try {
		return realpathSync.native(path);
	} catch {
		return null;
	}
};

/**
 * The part a library selector styles: the first class of its key compound.
 * Ancestors (`.dark .label`), state modifiers (`.tab.is-active`), pseudo-class
 * arguments and attribute values are context, not a part. An escaped name
 * (`.md\:flex`) is not cut short into a class that was never written.
 *
 * ponytail: a part whose class is not first in its compound (`.is-open.popover`)
 * is missed — a missed override, never a false one.
 */
const partClass = (sel: string): string | undefined =>
	ownLevel(keySelector(sel)).match(/\.(-?[_a-zA-Z][\w-]*)(?![\w\\-])/)?.[1];

/** The element a compound selector names, lowercased: `button.primary:hover` → `button`. */
const tagOf = (compound: string): string | null => /^[a-z][a-z0-9-]*/i.exec(compound)?.[0]?.toLowerCase() ?? null;

/**
 * The elements a key compound lands on, or null where that is not known: the
 * tag it names, or every element the markup puts all of its own classes on.
 *
 * Unknown rather than a guess: a compound naming neither, an interpolated one
 * (`${Icon}`, `.size-${s}`), an escaped class, a class no element carries, and
 * a class carried by an element the index records nothing for — a project
 * component, a tag the element map does not name — since the rule styles that
 * one too, and what it is is not shown.
 */
function compoundElements(
	compound: string,
	carriersByClass: ReadonlyMap<string, readonly ClassCarrier[]>,
): string[] | null {
	if (compound.includes('__loupe_interp__') || compound.includes('\\')) return null;
	const own = ownLevel(compound);
	const tag = tagOf(own);
	if (tag) return [tag];
	const [head, ...rest] = new Set(classesIn(own));
	if (head === undefined) return null;
	const on = (carriersByClass.get(head) ?? []).filter((c) => rest.every((k) => c.classes.includes(k)));
	const out: string[] = [];
	for (const c of on) {
		if (c.element === null) return null;
		out.push(c.element);
	}
	return out.length ? out : null;
}

/**
 * The design system's own stylesheets: the parts they style, and where they are.
 *
 * Recognises a system's internals by the classes its own sheets declare, not
 * only by `namespaces.external` prefix. `dirs` are resolved through symlinks, so
 * a vendored library is never checked as the project's own code. A sheet that
 * cannot be read fails nothing, but is reported: its classes go unrecognised.
 */
async function readLibrary(
	root: string,
	sources: readonly string[],
	tokenPrefixes: readonly string[],
	tokenSet: TokenSet,
): Promise<{ classes: Set<string>; dirs: string[]; unread: ParseError[] }> {
	const classes = new Set<string>();
	const dirs: string[] = [];
	const unread: ParseError[] = [];
	for (const src of sources) {
		const dir = realPath(under(root, src));
		if (!dir) continue; // not installed: nothing to recognise, and not an error
		dirs.push(dir);
		const budget = { left: 400 };
		for (const file of cssFilesUnder(dir, budget, ['.css', '.scss', '.less'])) {
			const shown = toPosix(relative(root, file));
			const syntax = await syntaxFor(file);
			if (!syntax.parse) {
				unread.push({ file: shown, message: `needs \`npm i -D ${syntax.missing}\` to be read` });
				continue;
			}
			let sheet: Root;
			try {
				sheet = syntax.parse(readFileSync(file, 'utf8'), { from: file });
			} catch (err) {
				unread.push({ file: shown, message: parseMessageOf(err, file) });
				continue;
			}
			harvestTokenDefs(sheet, tokenPrefixes, tokenSet);
			// Local names, hashed at build: nothing a consumer can reach to override.
			if (/\.module\.[^./\\]+$/i.test(file)) continue;
			sheet.walkRules((rule) => {
				const decls = [...ownDecls(rule)];
				// A theme block (`.dark { --color-bg: #111 }`) declares tokens, not a part.
				if (decls.length && decls.every((d) => d.prop.startsWith('--'))) return;
				for (const sel of resolvedSelectors(rule)) {
					if (/^[.#][\w-]+\s*\(/.test(sel)) continue; // a Less mixin definition is never emitted
					const part = partClass(sel);
					if (part) classes.add(part);
				}
			});
		}
		if (!budget.left)
			unread.push({ file: toPosix(relative(root, dir)), message: 'read the first 400 stylesheets only' });
	}
	return { classes, dirs, unread };
}

/**
 * A finding as a check hands it back: everything but the severity and rank,
 * which config and the catalog supply, plus any lines besides its own that a
 * suppression for it may sit on.
 */
export type Candidate = Omit<Finding, 'severity' | 'rank'> & { scopeLines?: readonly number[] | undefined };

/**
 * The lines a directive for a finding at `line` may sit on besides the
 * finding's own: the line above it. The one spelling of "the element's own
 * line and the one above" every channel anchors its suppressions to.
 */
const nearby = (line: number): number[] => [line, line - 1];

/**
 * One rule's verdict on one CSS declaration, whichever channel it came from.
 *
 * `undefined` leaves the declaration to the next check. `null` claims it and
 * passes it: `margin: 0` is the margin check's, and nothing after it may call
 * it a hardcoded value. A finding claims it and fails it.
 */
export type DeclarationCheck = (decl: Decl, ctx: Required<ClassifyContext>) => ClassifiedFinding | null | undefined;

/**
 * In order, most specific first. The first two supersede the verdict the
 * declaration would otherwise get, and only when their rule is live — see
 * `ClassifyContext.enabled`.
 */
const DECLARATIONS: readonly DeclarationCheck[] = [
	typographyInCss,
	systemOverride,
	margin,
	untokenizedType,
	layoutInCss,
	hardcodedValue,
];

/**
 * Which rule, if any, a single declaration violates.
 *
 * Shared by the stylesheet walk, the JSX inline-style walk and CSS-in-JS, so one
 * declaration cannot mean different things in different channels. At most ONE
 * finding per declaration, most specific first.
 *
 * `styling` reports whether the declaration counts as styling the element at
 * all, which feeds the raw-element and library-override logic.
 */
function classifyDeclaration(
	{ prop, value }: Decl,
	{
		boundSystem = [],
		boundText = [],
		isGrid = false,
		bareElement = false,
		surfaceOf = () => undefined,
		surfaced = () => true,
		enabled,
	}: ClassifyContext,
): { finding: ClassifiedFinding | null; styling: boolean } {
	const styling =
		isMarginProp(prop) ||
		isFlexDecl(prop, value) ||
		GAP_PROPS.has(prop) ||
		TYPE_PROPS.has(prop) ||
		isHardcodedTokenValue(prop, value) ||
		APPEARANCE_PROPS.has(prop);
	const ctx = { boundSystem, boundText, isGrid, bareElement, surfaceOf, surfaced, enabled };
	// Deliberately unbounded: `message` is part of what the dedupe tells two
	// findings apart by. The line is bounded once, at the end of `analyze`.
	for (const check of DECLARATIONS) {
		const verdict = check({ prop, value }, ctx);
		if (verdict !== undefined) return { finding: verdict, styling };
	}
	return { finding: null, styling };
}

/**
 * Rules whose remedy is one action for the whole rule, not one per declaration.
 *
 * Values are kept in the message because they are what the agent carries across
 * to the primitive; `code` drops them so baseline identity survives a value
 * tweak.
 */
const COLLAPSE_PER_RULE = new Set(['layout/in-css', 'typography/untokenized']);

/** The channel marker on every finding the inline channel reports, the token checks' included. */
const INLINE = ' (inline)';

/** The property a collapsible finding's message opens with: `gap: 8px` → `gap`. */
const propOf = (message: string): string => (message.split(':')[0] ?? message).trim();

/**
 * A finding's identity one declaration at a time, for the hook's pre-edit
 * comparison: `findingKey`, except that a collapsed finding is each of its
 * declarations.
 *
 * A collapsed finding's `code` is the sorted property list, and a lone one's is
 * its own declaration, so `.c { display: flex; gap: 8px }` losing its `gap`
 * changes the code although the edit introduced nothing. Compared per
 * declaration, that edit removed one; adding `gap` back to a lone `display:
 * flex` adds one, which the whole-rule key would not have noticed either.
 */
export const declarationKeys = (f: Pick<Finding, 'rule' | 'file' | 'code' | 'message'>): string[] => {
	if (!COLLAPSE_PER_RULE.has(f.rule)) return [findingKey(f)];
	const collapsed = `${f.rule}:`;
	const props = f.code?.startsWith(collapsed) ? f.code.slice(collapsed.length).split(',') : [propOf(f.message)];
	return props.map((p) => findingKey({ ...f, code: `${collapsed}${p}` }));
};

function collapsePerRule(pending: readonly PendingFinding[]): PendingFinding[] {
	const out: PendingFinding[] = [];
	const groups = new Map<RuleId, PendingFinding[]>();
	for (const f of pending) {
		if (!COLLAPSE_PER_RULE.has(f.rule)) {
			out.push(f);
			continue;
		}
		const group = groups.get(f.rule) ?? [];
		group.push(f);
		groups.set(f.rule, group);
	}
	for (const [rule, group] of groups) {
		const first = group[0];
		if (!first) continue;
		if (group.length === 1) {
			out.push(first);
			continue;
		}
		const props = [...new Set(group.map((f) => propOf(f.message)))];
		out.push({
			...first,
			// Bounded per contributor, so one long value cannot spend the whole
			// line. Safe here where it is not at capture: a collapsed finding
			// carries its own `code`, so identity does not fall back to this.
			message: group.map((f) => snippet(f.message)).join('; '),
			// Each hint keeps the line it was flagged on. The collapsed finding
			// reports at the first one, and `fix` matches every other against the
			// line it is actually written on rather than that one.
			hints: group.flatMap((f) => (f.hints ?? []).map((h) => ({ ...h, line: f.line }))),
			code: `${rule}:${props.sort().join(',')}`,
		});
	}
	return out;
}

/**
 * A parsed stylesheet, reduced to what the walk reads: each rule, with its own
 * declarations, and every token the sheet defines. Plain data, so a sheet whose
 * bytes have not changed is never parsed again.
 */
function extractSheet(root: Root, text: string, tokenPrefixes: readonly string[]): SheetExtract {
	// What a rule's own lines say, for the deletion `css/dead-class` offers in
	// the editor: an extent in lines is only safe if it is the whole of them.
	const srcLines = text.split('\n');
	const rules: RuleExtract[] = [];
	root.walkRules((cssRule) => {
		const selectors = resolvedSelectors(cssRule);
		// Kept, marked: no markup binds it, but its `var()`s are still read.
		const unbound = !selectors.some((s) => classesIn(s).length);
		const line = cssRule.source?.start?.line ?? 1;
		const media = mediaQuery(cssRule) || undefined;
		rules.push({
			line,
			selectors,
			isGrid: ruleIsGrid(cssRule),
			...(media === undefined ? {} : { media }),
			decls: [...ownDecls(cssRule)].map((d) => ({ prop: d.prop, value: d.value, line: d.source?.start?.line ?? line })),
			// No class, so nothing can be dead.
			cut: unbound ? null : deletableRule(cssRule, srcLines),
			...(unbound ? { unbound } : {}),
		});
	});
	return { rules, defs: tokenDefsIn(root, tokenPrefixes) };
}

export async function analyze(
	config: Config,
	// `judge` collects the controls a `judge` detector names, for `check --judge`
	// to ask about. Off, the scanner never sees those detectors.
	// `suppress: false` reads directives (still listed, still checked for form)
	// but mutes nothing: the full audit.
	// `cache` reuses each unchanged file's contribution from the last run
	// (`index-cache.ts`). Off unless asked for: the CLI, the server and the
	// language server ask; a library caller gets a run that writes nothing.
	// `contents` stands in for what is on disk, by repo-relative path: the hook
	// asks what a file's findings were before the edit it is looking at the
	// result of, and the file now holds the edit.
	{
		scope = null,
		judge = false,
		suppress = true,
		cache: useCache = false,
		contents,
	}: {
		scope?: readonly string[] | null;
		judge?: boolean;
		suppress?: boolean;
		cache?: boolean;
		contents?: ReadonlyMap<string, string>;
	} = {},
): Promise<AnalyzeResult> {
	const ds = config.designSystem;
	const ruleIsLive = (rule: RuleId): boolean => config.enabled[rule];
	/** A candidate completed into a finding: the severity the config sets and the rank the catalog gives. */
	const complete = <C extends Omit<Finding, 'severity' | 'rank'>>(c: C): C & Pick<Finding, 'severity' | 'rank'> => ({
		...c,
		severity: config.severityOf(c.rule),
		rank: RULES[c.rule].rank,
	});
	const surfaceOf = (b: Binding): StylingSurface | undefined =>
		surfaceFor(config.componentRegistry, b.package, b.component);
	const recorded = surfacesRecorded(config.componentRegistry);
	const surfaced = (b: Binding): boolean => recorded(b.package, b.component);
	// How the active profiles say their packages and tokens reach a page.
	const delivery = activeDelivery(config);
	const parseSuppressions = makeSuppressionParser(config.suppression);
	// Bounded, and loud when the bound trips: the index is repo-wide whatever the
	// scope, so a hook on one file under a home directory with a `package.json`
	// in it walked the whole home directory. Stopping short and carrying on would
	// report "clean" for everything past the ceiling.
	const limit = analyzeEntryBudget(config.maxEntries);
	const files = discover({ root: config.root, sources: config.sources, limit });
	if (files.truncated) throw new TreeTooLarge(limit);

	// Nothing a person wrote is this big, and a generated blob costs more to
	// parse than every finding it could produce.
	const MAX_BYTES = 1_500_000;
	const tooBig = (abs: string, rel: string): boolean => {
		const given = contents?.get(rel);
		if (given !== undefined) return Buffer.byteLength(given) > MAX_BYTES;
		try {
			return statSync(abs).size > MAX_BYTES;
		} catch {
			return false;
		}
	};
	const read = (abs: string, rel: string): string => contents?.get(rel) ?? readFileSync(abs, 'utf8');

	// Seeded from the design system's shipped token stylesheet, then topped up
	// with anything the project defines itself.
	const tokenPrefixes = ds.tokenPrefixes ?? [];
	const tokenSet: TokenSet = readTokenSources(config.root, ds.tokenSources, tokenPrefixes);
	// What the active profiles say each token is for. Absent, every suggestion
	// below is made from the generic table exactly as before.
	tokenSet.scopes = mergeScopes(activeProfiles(config).map((p) => p.tokenScopes));
	const scopes = tokenSet.scopes;
	// Real paths on both sides: the walk never follows a symlink below the root,
	// so the root is the only link a discovered path can have come through.
	const realRoot = realPath(config.root) ?? config.root;
	const library = await readLibrary(realRoot, ds.styleSources, tokenPrefixes, tokenSet);
	const isLibrarySheet = (rel: string): boolean => {
		const abs = join(realRoot, rel);
		return library.dirs.some((d) => abs === d || abs.startsWith(`${d}${sep}`));
	};
	/** Resolved after the walk: an empty token set proves nothing. */
	const tokenRefs: TokenRef[] = [];
	/** The same references, with what each lands on — and the inline channel's too — for `tokens/misapplied-token`. */
	const scopedRefs: ScopedRef[] = [];
	/** The tokens the project's own stylesheets define. Read only by `tokens/undelivered`. */
	const projectTokens: TokenSet = emptyTokenSet();

	const findings: Finding[] = [];
	const directives: Directive[] = [];
	const diagnostics: Diagnostics = {
		parseErrors: [...library.unread],
		filesScanned: 0,
		tokensKnown: tokenSet.known.size,
	};
	const suppByFile = new Map<string, Suppressions>();
	const ledger = new MuteLedger();
	const inScope = scope ? new Set(scope) : null;
	const reports = (rel: string): boolean => !inScope || inScope.has(rel);

	const suppressionsFor = (rel: string, text: string): Suppressions => {
		const cached = suppByFile.get(rel);
		if (cached) return cached;
		const parsed = parseSuppressions(text, rel);
		if (!suppress) parsed.byLine.clear();
		suppByFile.set(rel, parsed);
		return parsed;
	};

	/**
	 * Complete a check's finding and keep it — unless its rule is off, its file
	 * is out of scope, or a directive on its line, the line above, or one of
	 * its `scopeLines` suppresses it.
	 */
	const report = ({ scopeLines, rule, file, line, message, ...f }: Candidate): void => {
		if (!config.enabled[rule] || !reports(file)) return;
		const supp = suppByFile.get(file);
		if (supp && ledger.mute(supp, line, rule, scopeLines)) return;
		// Keys in one order whichever channel built the candidate, so `--format json` reads alike.
		const { severity, rank } = complete({ rule, file, line, message });
		findings.push({ rule, severity, file, line, message, ...f, rank });
	};

	/**
	 * Every `var(--prefix-…)` a declaration's value names, recorded for the
	 * token rules: `tokens/unknown-token` and `tokens/undelivered` read the
	 * reference, `tokens/misapplied-token` reads it with the value and what the
	 * declaration lands on — only where a profile declares scopes to hold it to.
	 *
	 * `elements` is what the declaration is shown to style; null where this
	 * channel contributes to the first two rules alone.
	 */
	const noteTokenRefs = (
		value: string,
		at: Omit<TokenRef, 'name'>,
		elements: readonly string[] | null,
		{ refs = true }: { refs?: boolean } = {},
	): void => {
		for (const name of tokenRefsIn(value, tokenPrefixes)) {
			if (refs) tokenRefs.push({ ...at, name });
			if (scopes && elements) scopedRefs.push({ ...at, name, value, elements: [...elements] });
		}
	};

	// ── index markup, repo-wide ───────────────────────────────────────────────
	const referenced = new Set<string>();
	const stems = new Set<string>();
	/** class -> every component binding that carries it */
	const bindings = new Map<string, Binding[]>();
	const rawEls: RawElement[] = [];
	/** class -> every element carrying it, for the token pass to know what a rule lands on */
	const carriersByClass = new Map<string, ClassCarrier[]>();
	const inlineStyles: InlineStyleElement[] = [];
	const cssInJs: CssInJsTemplate[] = [];
	const composites: Composite[] = [];
	// The registry's AST rules, run per file by the scanner. They exist for the
	// wrong choice the composite matcher cannot see: one control, under the
	// four-node floor.
	// `judge` detectors only when this run judges: one costs a walk of the file's
	// component ranges, which no other run should pay for. The rules are in the
	// cache's fingerprint, so a judged run and a plain one keep a copy each.
	const patternRules: PatternRule[] = (config.patterns ?? []).flatMap((p) =>
		p.rules.filter((spec) => judge || spec.rule !== 'judge').map((spec) => ({ patternId: p.id, spec })),
	);
	const cache = useCache
		? new IndexCache(config.root, {
				ds,
				patternRules,
				suppression: config.suppression,
				tokenPrefixes,
				maxBytes: MAX_BYTES,
			})
		: null;
	/** A file's bytes, or null when it cannot be read: an unreadable file contributes nothing. */
	const readOrNull = (abs: string, rel: string): string | null => {
		try {
			return read(abs, rel);
		} catch {
			return null;
		}
	};
	/**
	 * What the cache knows about a file. Never asked about a file `contents`
	 * stands in for: the cache describes the bytes on disk, and those are not
	 * the ones being analyzed. With no lookup, nothing is stored either, and the
	 * entry the disk's bytes earned is kept as it was.
	 */
	const lookup = (abs: string, rel: string): Lookup | null => {
		if (!contents?.has(rel)) return cache?.lookup(abs, rel) ?? null;
		cache?.keep(rel);
		return null;
	};
	/** Whether a file holds anything the suppression parser read as a directive. */
	const hasDirectives = (supp: Suppressions): boolean => supp.directives.length > 0 || supp.malformed.length > 0;
	/**
	 * Too big to be anything a person wrote — from the stat a cache lookup already
	 * made, where one did.
	 */
	const oversized = (abs: string, rel: string, look: Lookup | null): boolean =>
		look ? (look.stat?.size ?? 0) > MAX_BYTES : tooBig(abs, rel);
	const controls: Control[] = [];
	const ruleHits: (RuleHit & { file: string })[] = [];
	const importsByFile = new Map<string, Set<string>>();
	const componentImports: ComponentImport[] = [];

	// Two passes over the markup. The first decides, per file, whether the cache
	// answers or the file has to be scanned, reading only what it must; the
	// misses are then scanned together, across workers when there are enough of
	// them. The second consumes every file in discovery order, exactly as one
	// pass would have, so where a scan was made never shows in the result.
	type MarkupFile = { rel: string; look: Lookup | null; text: string | null; scan: ScanResult | null };
	const markup: MarkupFile[] = [];
	const misses: ScanJob[] = [];
	const missAt: number[] = [];
	for (const { abs, rel } of files.markup) {
		const look = lookup(abs, rel);
		if (oversized(abs, rel, look)) continue;
		const hit = look?.entry?.scan ? look.entry : null;
		// The bytes are needed to scan, and to read suppressions from a file that
		// has any; a cached file without one is never opened.
		let text = look?.text ?? null;
		if (!hit || hit.d) {
			text ??= readOrNull(abs, rel);
			if (text === null) continue;
		}
		const file: MarkupFile = { rel, look, text, scan: hit?.scan ? loadScan(hit.scan) : null };
		if (!file.scan) {
			missAt.push(markup.length);
			misses.push({ rel, text: text ?? '' });
		}
		markup.push(file);
	}
	const scans = await scanMany(misses, ds, patternRules);
	missAt.forEach((at, k) => {
		const file = markup[at] as MarkupFile;
		file.scan = scans[k] as ScanResult;
	});

	for (const { rel, look, text, scan } of markup) {
		const scanned = scan as ScanResult;
		diagnostics.filesScanned++;
		const supp = suppressionsFor(rel, text ?? '');
		// A parse failure is never kept: it can be the parser's, and an upgraded
		// parser is not in the fingerprint. A file that fails is rare and re-read.
		if (look && !look.entry?.scan && !scanned.parseError)
			cache?.store(look, rel, text ?? '', { d: hasDirectives(supp), scan: storeScan(scanned) });
		if (scanned.parseError) diagnostics.parseErrors.push({ file: rel, message: scanned.parseError });
		for (const t of scanned.referenced) referenced.add(t);
		for (const t of scanned.stems) stems.add(t);
		for (const b of scanned.bindings) {
			if (b.cls === undefined) continue;
			const group = bindings.get(b.cls) ?? [];
			group.push(b);
			bindings.set(b.cls, group);
		}
		rawEls.push(...scanned.rawEls);
		// Only collected where a profile declares scopes to check.
		if (scopes)
			for (const c of scanned.carriers)
				for (const cls of new Set(c.classes)) {
					const list = carriersByClass.get(cls);
					if (list) list.push(c);
					else carriersByClass.set(cls, [c]);
				}
		inlineStyles.push(...scanned.inlineStyles);
		cssInJs.push(...scanned.cssInJs);
		composites.push(...scanned.composites);
		for (const h of scanned.ruleHits) ruleHits.push({ ...h, file: rel });
		controls.push(...scanned.controls);
		if (scanned.imports) importsByFile.set(rel, scanned.imports);
		for (const ci of scanned.componentImports) componentImports.push({ ...ci, file: rel });
	}

	/**
	 * What a stylesheet rule lands on: the element its key compound names, or
	 * every element the markup puts all of its key compound's classes on. Empty
	 * when any one of its selectors says nothing — a scope is only held against
	 * what is shown.
	 */
	const elementsOf = (selectors: readonly string[]): string[] => {
		if (!scopes) return [];
		const out = new Set<string>();
		for (const sel of selectors) {
			const found = compoundElements(keySelector(sel), carriersByClass);
			if (!found) return [];
			for (const e of found) out.add(e);
		}
		return [...out];
	};
	/**
	 * The same for a selector nested in a CSS-in-JS template, written as the
	 * comma-joined list it is: every selector in it counts. A `&` there stands for
	 * whatever encloses it, which a nested group does not carry, so it is not known.
	 */
	const nestedElements = (selector: string): string[] => {
		const selectors = list.comma(selector);
		return selectors.some((sel) => keySelector(sel).includes('&')) ? [] : elementsOf(selectors);
	};

	// The blocks the project's own `block.json` files name, read on the same
	// pass: their wrapper classes are the project's, under an external prefix.
	const blockNames = new Set<string>();
	// A component file whose `<style>` blocks are read as a stylesheet is where
	// the classes they style are used, whatever the preset's reference globs say.
	const referenceFiles = [...files.references];
	const asReference = new Set(referenceFiles.map((f) => f.rel));
	for (const f of files.styles) if (hasEmbeddedStyles(f.rel) && !asReference.has(f.rel)) referenceFiles.push(f);
	for (const { abs, rel } of referenceFiles) {
		const look = lookup(abs, rel);
		if (oversized(abs, rel, look)) continue;
		if (look?.entry?.refs) {
			for (const t of look.entry.refs) referenced.add(t);
			for (const t of look.entry.stems ?? []) stems.add(t);
			if (look.entry.block) blockNames.add(look.entry.block);
			diagnostics.filesScanned++;
			continue;
		}
		// An unreadable reference file just contributes nothing.
		const read = look?.text ?? readOrNull(abs, rel);
		if (read === null) continue;
		// An Astro component's own `<style>` selectors are declarations, not uses.
		const text = hasEmbeddedStyles(rel) ? withoutStyles(read) : read;
		const found = harvestTokens(text);
		const built = harvestPhpStems(text, harvestStems(text));
		for (const t of found) referenced.add(t);
		for (const t of built) stems.add(t);
		const block = isBlockManifest(rel) ? blockName(text) : null;
		if (block) blockNames.add(block);
		diagnostics.filesScanned++;
		if (look)
			cache?.store(look, rel, read, { d: false, refs: [...found], stems: [...built], ...(block ? { block } : {}) });
	}
	const ownBlocks = [...blockNames].flatMap((name) => blockClasses(name) ?? []);
	/** A class under the wrapper prefix of one of the project's own blocks (`wp-block-acme-`). */
	const isOwnBlock = (cls: string): boolean => ownBlocks.some((b) => cls.startsWith(b.prefix));
	/** The wrapper class itself (`wp-block-acme-card`), which WordPress writes and no source spells. */
	const isBlockWrapper = (cls: string): boolean => ownBlocks.some((b) => cls === b.wrapper);

	// ── walk CSS ──────────────────────────────────────────────────────────────
	const styledClasses = new Set<string>(); // classes CSS actually styles — feeds system/raw-element
	const layoutClasses = new Set<string>(); // classes whose CSS lays something out — feeds the same rule for div/span
	const declared: DeclaredClass[] = []; // every key class a stylesheet rule declares — feeds css/dead-class
	// What each class some raw element carries is set to, and the verdict it got
	// — for `system/raw-element` to say what converting the element would change.
	const onRaw = new Set(ruleIsLive('system/raw-element') ? rawEls.flatMap((el) => el.classes) : []);
	const rawClassDecls = new Map<string, ClassDecl[]>();

	// `stylesheet/unparsed`, per stylesheet the discovery pass found:
	//   the design system's own sheet                     → skipped, not the project's
	//   unreadable from disk                              → skipped silently
	//   larger than MAX_BYTES                             → stylesheet/unparsed, generated
	//   its syntax needs a plugin the project has not
	//   installed (`postcss-scss`, `postcss-less`)        → stylesheet/unparsed
	//   postcss throws parsing it                         → stylesheet/unparsed
	//   otherwise                                         → walked, and its rules checked
	for (const { abs, rel } of files.styles) {
		if (isLibrarySheet(rel)) continue; // the design system's own sheet, not the project's
		const look = lookup(abs, rel);
		const hit = look?.entry?.sheet ? look.entry : null;
		let text = look?.text ?? null;
		if (!hit || hit.d) {
			text ??= readOrNull(abs, rel);
			if (text === null) continue;
		}
		diagnostics.filesScanned++;
		const supp = suppressionsFor(rel, text ?? ''); // cached for `report`
		// Unreadable is a hole in coverage, not a diagnostic: it reports as a
		// finding, so a clean run always means "checked and clean".
		const unparsed = (message: string, code?: string): void => {
			diagnostics.parseErrors.push({ file: rel, message });
			if (config.enabled['stylesheet/unparsed'] && reports(rel))
				findings.push(complete({ rule: 'stylesheet/unparsed', file: rel, line: 1, message, code: code ?? message }));
		};

		if (oversized(abs, rel, look)) {
			unparsed(`stylesheet over ${Math.round(MAX_BYTES / 1000)}kB — skipped as generated`);
			continue;
		}

		// Asked even of a cached sheet: whether the syntax plugin is installed is
		// about this machine now, not about the bytes. An Astro component's blocks
		// name their own language; a cached one was parsed already, so plain will do.
		const embedded = hasEmbeddedStyles(rel);
		const syntax = await syntaxFor(embedded && text !== null ? `${rel}${embeddedSyntaxExt(text)}` : rel);
		if (syntax.missing !== undefined) {
			unparsed(`needs \`npm i -D ${syntax.missing}\` to be checked`);
			continue;
		}

		let sheet: SheetExtract;
		if (hit?.sheet) sheet = hit.sheet;
		else {
			const src = text ?? '';
			let root: Root | undefined;
			let failed: SheetExtract | undefined;
			// `map: false`: a sheet naming its source map otherwise reports a syntax
			// error at the original file's absolute path, which no other clone has.
			try {
				// Only the `<style>` blocks of a component file, in place: lines and
				// columns stay the file's own.
				root = syntax.parse(embedded ? stylesOnly(src) : src, { from: abs, map: false });
			} catch (err) {
				// Keyed on the reason alone. The position moves with every line added
				// above the error, and the hook would call the same error a new one.
				failed = { error: parseMessageOf(err, abs), reason: parseReasonOf(err) };
			}
			sheet = failed ?? extractSheet(root as Root, src, tokenPrefixes);
			// Kept only when it parsed, for the reason above: a project's postcss-scss
			// is not in the fingerprint either.
			if (look && !failed) cache?.store(look, rel, src, { d: hasDirectives(supp), sheet });
		}
		if ('error' in sheet) {
			unparsed(sheet.error, sheet.reason);
			continue;
		}

		const emit = (f: PendingFinding): void => report({ ...f, file: rel, code: f.code ?? f.message });

		for (const [name, value] of sheet.defs) {
			addTokenDef(tokenSet, name, value);
			// Kept apart as well: a token the project defines itself arrives with its
			// own stylesheet, and is no evidence about the design system's.
			if (delivery?.tokens) addTokenDef(projectTokens, name, value);
		}

		for (const cssRule of sheet.rules) {
			const ruleLine = cssRule.line;
			const selectors = cssRule.selectors;
			const scopeLines = nearby(ruleLine);
			// A rule naming no class correlates with no markup, so no other check has
			// anything to say about it. A token it names is as misspelled, and as
			// undelivered, as one in a class rule.
			if (cssRule.unbound) {
				for (const decl of cssRule.decls)
					for (const name of tokenRefsIn(decl.value, tokenPrefixes))
						tokenRefs.push({ file: rel, line: decl.line, name, prop: decl.prop.toLowerCase(), scopeLines });
				continue;
			}
			const allClasses = [...new Set(selectors.flatMap(classesIn))];
			// Kept per selector as well as pooled: deleting the rule for one dead
			// class is only safe if every selector in the list names that class.
			const keyClassesPer = selectors.map(keyClassesIn);
			const keyClasses = [...new Set(keyClassesPer.flat())];

			// Bindings correlate against the KEY selector only: `.card .title`
			// styles `.title`, so `.card`'s component must not answer for it, and
			// `li:not(.btn)` styles no `.btn`.
			const bound = keyClasses.flatMap((c) => bindings.get(c) ?? []);
			const boundSystem = bound.filter((b) => b.isSystem);
			const boundText = bound.filter((b) => b.isText);
			const isGrid = cssRule.isGrid;
			// Every selector: one classed selector in the list, and the margin lands
			// on a component's part as well.
			const bareElement = selectors.every(keysBareElement);
			// Carried so a browser-side reader can resolve this rule to the elements
			// it styles: the comma-joined selector list is a valid `querySelectorAll`
			// argument, the media condition what `matchMedia` takes. `undefined`
			// rather than `''`, so the field is absent when a rule is unconditional.
			const selector = selectors.join(', ');
			const media = cssRule.media;
			const elements = elementsOf(selectors);
			let touchesStyle = false;
			let touchesLayout = false;

			// Held rather than emitted directly: if this rule turns out to target a
			// third-party component's internals, "stop styling this" supersedes
			// every per-declaration remedy inside it.
			const pending: PendingFinding[] = [];
			const onRawKeys = keyClasses.filter((c) => onRaw.has(c));
			const classDecls: ClassDecl[] = [];

			for (const decl of cssRule.decls) {
				const prop = decl.prop.toLowerCase();
				const line = decl.line;
				const { finding, styling } = classifyDeclaration(
					{ prop, value: decl.value },
					{ boundSystem, boundText, isGrid, bareElement, surfaceOf, surfaced, enabled: ruleIsLive },
				);
				if (onRawKeys.length)
					classDecls.push({ prop, value: decl.value, isGrid, boundSystem, boundText, now: finding?.rule ?? null });
				if (styling) touchesStyle = true;
				if (isLayoutDecl({ prop, value: decl.value })) touchesLayout = true;
				noteTokenRefs(decl.value, { file: rel, line, prop, scopeLines }, elements);
				if (finding) pending.push({ ...finding, line, scopeLines });
			}

			if (touchesStyle) for (const c of allClasses) styledClasses.add(c);
			if (touchesLayout) for (const c of allClasses) layoutClasses.add(c);

			// Reaching into a third-party component's internals replaces the
			// per-declaration findings rather than adding to them. A class under a
			// project block's wrapper prefix is not one: its declarations get their
			// own verdicts.
			const override =
				touchesStyle && ruleIsLive('system/override')
					? libraryOverride(
							keyClasses,
							(c) => config.isExternal(c) || library.classes.has(c),
							(c) => config.isProject(c) || isOwnBlock(c),
						)
					: null;
			if (override) emit({ ...override, line: ruleLine, scopeLines, selector, media });
			else for (const f of collapsePerRule(pending)) emit({ ...f, selector, media, elements });
			// A library internal is reported whole whatever binds it, so converting
			// the element changes nothing about it.
			if (!override)
				for (const c of onRawKeys) {
					const list = rawClassDecls.get(c) ?? [];
					list.push(...classDecls);
					rawClassDecls.set(c, list);
				}

			const cut = cssRule.cut;
			for (const cls of keyClasses)
				declared.push({
					file: rel,
					line: ruleLine,
					cls,
					scopeLines,
					cut: cut && keyClassesPer.every((k) => k.includes(cls)) ? cut : undefined,
				});
		}
	}

	for (const f of deadClasses(declared, {
		referenced,
		stems: [...stems],
		isProject: config.isProject,
		// A block's wrapper class exists only in rendered output, whatever namespace claims it.
		isNeverDead: (c) => config.isNeverDead(c) || isBlockWrapper(c),
	}))
		report(f);

	// ── inline styles ─────────────────────────────────────────────────────────
	// Same rules, other channel.
	for (const el of inlineStyles) {
		const scopeLines = nearby(el.line);
		// Read before the scope skip, as a CSS-in-JS template's are: a token use
		// outside the scope still decides where `tokens/undelivered` is anchored.
		for (const d of el.decls)
			for (const name of tokenRefsIn(d.value, tokenPrefixes))
				tokenRefs.push({ file: el.file, line: d.line ?? el.line, name, prop: d.prop, scopeLines, suffix: INLINE });
		// `report` would drop it anyway; skipping first keeps a scoped hook run
		// from classifying every inline style in the repo on every edit.
		if (!reports(el.file)) continue;
		const whole = ruleIsLive('system/inline-style') ? inlineStyle(el, ds.allowedInlineStyles) : null;
		if (whole) {
			report({ ...whole, file: el.file, line: el.line, code: whole.code ?? whole.message, scopeLines });
			continue;
		}

		const isGrid = el.decls.some((d) => isGridDecl(d.prop, d.value));
		const pending: PendingFinding[] = [];
		// An inline style is on exactly the element it is written on — where what
		// that element is is known.
		const elements = el.element ? [el.element] : [];
		for (const d of el.decls) {
			// Scopes only: an inline style's `var()` is this element's own business
			// for the two rules that answer for a file or the project.
			noteTokenRefs(d.value, { file: el.file, line: d.line ?? el.line, prop: d.prop, scopeLines }, elements, {
				refs: false,
			});
			const { finding } = classifyDeclaration(d, { isGrid, enabled: ruleIsLive });
			if (finding)
				pending.push({
					...finding,
					// The classifier sees the translated declaration, which is not what
					// the file says. Only the span points back at the bytes it came from.
					hints: finding.hints?.map((h) => ({ ...h, span: d.span })),
					line: d.line ?? el.line,
					code: finding.code ?? finding.message,
					suffix: INLINE,
				});
		}
		for (const f of collapsePerRule(pending))
			report({
				...f,
				file: el.file,
				message: `${f.message}${f.suffix ?? ''}`,
				code: f.code ?? f.message,
				scopeLines,
				elements,
			});
	}

	// ── CSS-in-JS template literals ───────────────────────────────────────────
	// The third channel, through the same classifier. A `styled(Button)` template
	// is the stylesheet pass's "class bound to a design-system component".
	for (const tpl of cssInJs) {
		const supp = suppByFile.get(tpl.file);
		if (!reports(tpl.file)) {
			// Read for `tokens/undelivered` alone, which answers for the whole project:
			// a token use outside the scope still decides where it is anchored, as a
			// stylesheet's does. Nothing here is reported.
			if (supp && !tpl.error)
				for (const group of tpl.groups)
					for (const d of group.decls)
						noteTokenRefs(
							d.value,
							{ file: tpl.file, line: d.line ?? tpl.line, prop: d.prop, scopeLines: [tpl.line] },
							null,
						);
			continue;
		}
		if (tpl.error) {
			// Not a finding: an interpolation-driven template is opaque by design.
			// It is still recorded, so a clean report can be checked against it.
			diagnostics.parseErrors.push({ file: tpl.file, message: `css-in-js at line ${tpl.line}: ${tpl.error}` });
			continue;
		}

		const key = {
			...(tpl.component ? { component: tpl.component } : {}),
			...(tpl.package ? { package: tpl.package } : {}),
		};
		const boundSystem: Binding[] = tpl.isSystem ? [{ tag: tpl.target, isSystem: true, ...key }] : [];
		const boundText: Binding[] = tpl.isText ? [{ tag: tpl.target, isSystem: true, isText: true, ...key }] : [];
		// What the template styles, for a token scope: a design-system component as
		// the component it is, a tag as itself. A project component renders
		// whatever its own markup says, so it is not known.
		const self = tpl.isSystem
			? (tpl.component ?? tpl.target)
			: tpl.target && /^[a-z]/.test(tpl.target)
				? tpl.target
				: null;

		for (const group of tpl.groups) {
			const onTarget = group.onTarget;
			const pending: PendingFinding[] = [];
			// The styled element itself — the component it is, whatever the file
			// called it — or what every selector of a nested group's list lands on.
			let elements: string[] = [];
			if (onTarget) elements = scopes && self ? [self] : [];
			else if (group.selector) elements = nestedElements(group.selector);
			for (const d of group.decls) {
				if (supp)
					noteTokenRefs(
						d.value,
						{ file: tpl.file, line: d.line ?? tpl.line, prop: d.prop, scopeLines: [tpl.line] },
						elements,
					);
				const { finding } = classifyDeclaration(d, {
					boundSystem: onTarget ? boundSystem : [],
					boundText: onTarget ? boundText : [],
					isGrid: group.isGrid,
					surfaceOf,
					surfaced,
					enabled: ruleIsLive,
				});
				if (finding) pending.push({ ...finding, line: d.line ?? tpl.line });
			}
			// Held whole, not bounded here: the selector is the only thing telling two
			// otherwise identical findings in one template apart, and it never reaches
			// `code`. It rides in `suffix`, and the line bound at the end of `analyze`
			// shortens it from the front.
			const where = group.selector ? ` in \`${group.selector}\`` : '';
			for (const f of collapsePerRule(pending))
				report({
					...f,
					file: tpl.file,
					message: `${f.message}${where} (css-in-js)`,
					code: `css-in-js:${f.code ?? f.message}`,
					suffix: `${where} (css-in-js)`,
					scopeLines: nearby(tpl.line),
					elements,
				});
		}
	}

	// ── the checks that read the whole index ─────────────────────────────────
	for (const f of rawElements(ruleIsLive('system/raw-element') ? rawEls.filter((el) => reports(el.file)) : [], {
		layoutComponents: ds.layoutComponents,
		styledClasses,
		layoutClasses,
		registry: config.componentRegistry,
		promotion: {
			decls: rawClassDecls,
			// The same classifier, with the analog bound alongside whatever the
			// rule's classes are already bound to.
			verdictAs: (d, as) =>
				classifyDeclaration(
					{ prop: d.prop, value: d.value },
					{
						boundSystem: [...d.boundSystem, as],
						boundText: as.isText ? [...d.boundText, as] : d.boundText,
						isGrid: d.isGrid,
						surfaceOf,
						surfaced,
						enabled: ruleIsLive,
					},
				).finding?.rule ?? null,
			severityOf: config.severityOf,
			textComponents: ds.textComponents,
		},
	}))
		report(f);
	for (const f of compositeFindings({
		found: composites,
		hits: ruleHits,
		registry: config.patterns ?? [],
		importsByFile,
		enabled: ruleIsLive,
	}))
		report(f);
	for (const f of currency(componentImports, config.componentRegistry, ruleIsLive)) report(f);
	// What a remedy naming a package would cost here: nothing for a package the
	// project already imports or the host provides, a bundling note otherwise.
	// A note, never the message or code, so a baseline keyed on either survives.
	annotateReach(findings, {
		delivery,
		imports: componentImports,
		dependencies: projectDependencies(config.root),
		dsPackages: ds.packages,
	});

	// ── malformed suppressions ────────────────────────────────────────────────
	for (const [file, s] of suppByFile) {
		directives.push(...s.directives);
		if (!config.enabled['suppression/malformed'] || !reports(file)) continue;
		for (const m of s.malformed) findings.push(complete({ ...m, code: m.message }));
	}

	// ── the token pass ────────────────────────────────────────────────────────
	// Deferred to here: the token set is only complete once every stylesheet has
	// been read.

	// Name the replacement instead of the namespace.
	for (const f of findings) {
		const elements = f.elements ?? [];
		delete f.elements;
		// An empty array is still working state — `collapsePerRule` produces one
		// whenever it merges a group where nothing carried a hint. Dropped here too,
		// or `"hints": []` rides out into `--format json`.
		if (!f.hints?.length) {
			delete f.hints;
			continue;
		}
		// Match first, render from the match, so the message a reader sees is a
		// rendering of what `fix` acts on rather than a second account of it. One
		// entry per flagged declaration, matched or not: an entry with no tokens is
		// how `fix` knows a declaration was never substituted.
		//
		// One token is applied unattended only where it is in its declared scope on
		// what this styles. Off it — or scoped to a kind of element nothing here
		// shows this to be — it is a question, the way two on-role tokens are.
		//
		// A value matched part by part — `4px 4px 0 0`, `border: 1px solid #ddd` —
		// or by a token equal to it in another unit (`0.25rem` for `4px`) is
		// settled by `fix --judge` without a question, so it is held the same way,
		// and the review names the token.
		const hold = scopes
			? (token: string): string | null => {
					const fit = fitOf(scopes, token, elements);
					return fit.fit === 'off' || fit.fit === 'unknown' ? fit.why : null;
				}
			: null;
		f.suggest = f.hints.map((h) => {
			const tokens = tokensFor(tokenSet, h.prop, h.value);
			const [only] = tokens;
			let review: string | null = null;
			if (hold && only !== undefined && tokens.length === 1) review = hold(only);
			else if (hold && !tokens.length) {
				const plan = planValue(tokenSet, h.prop, h.value, hold);
				if (plan && plan !== 'none') review = plan.review ?? null;
			}
			return review ? { ...h, tokens, review } : { ...h, tokens };
		});
		// Replaces what the classifier bounded rather than appending to it.
		// `declarationMessage` is the single place that decides how it reads.
		f.message = declarationMessage(f.suggest, f.suffix ?? '');
		if (f.rule === 'tokens/hardcoded-value' && f.hints.length === 1) f.decl = f.hints[0];
		delete f.hints;
		// `suffix` stays until the message is bounded below, which needs to know
		// which part of it is the channel marker. Nothing downstream of that sees it.
	}

	// Gated on the design system's own tokens, counted before the walk added the
	// project's: one project-defined `--wpds-brand-color` is not a set to check
	// the design system's names against.
	if (diagnostics.tokensKnown) for (const f of unknownTokenFindings(tokenRefs, tokenSet.known)) report(f);
	for (const f of misappliedTokens(scopedRefs, scopes, tokenSet.known)) report(f);
	if (ruleIsLive('tokens/undelivered'))
		for (const f of undelivered({
			root: config.root,
			ignore: config.sources.ignore ?? [],
			tokens: delivery?.tokens ?? null,
			refs: tokenRefs,
			prefixes: tokenPrefixes,
			projectDefined: projectTokens.known,
			reports,
		}))
			report(f);

	// Run BEFORE the line bound below, so a cap cannot decide whether a finding
	// survives.
	const unique = dedupe(findings);

	// One report line per finding, bounded once — here, because the token pass
	// above is the last of several writers of `message`. Each captured snippet is
	// bounded where it was captured; this bounds what they add up to, keeping the
	// channel marker on the end.
	for (const f of unique) f.message = boundMessage(f.message, f.suffix);
	// `suffix` is not dropped here: `--judge` runs after this and recomposes the
	// message of anything it settles. It is dropped where the output is built.

	unique.sort((a, b) => b.rank - a.rank || byBytes(a.file, b.file) || a.line - b.line);
	directives.sort((a, b) => byBytes(a.file, b.file) || a.line - b.line);

	// Controls are muted here, before the ledger settles, so a directive for
	// `patterns/judged-redirect` is credited on a `--judge` run.
	const liveControls =
		judge && config.enabled['patterns/judged-redirect']
			? controls.filter((c) => {
					const supp = suppByFile.get(c.file);
					return reports(c.file) && !(supp && ledger.mute(supp, c.line, 'patterns/judged-redirect'));
				})
			: null;

	// What each directive muted, once every finding has been offered to it. Only
	// where this run applied suppressions: with them off, or outside the scope,
	// nothing was offered and everything would read as stale. A judged rule is
	// only exercised under `--judge`.
	if (suppress)
		ledger.settle(
			directives.filter((d) => reports(d.file)),
			judge ? new Set() : JUDGE_ONLY_RULES,
		);

	cache?.save();

	return {
		findings: unique,
		directives,
		diagnostics,
		blocking: isBlocking(unique),
		// Only when the design system's own sources yielded tokens. The walk adds
		// whatever the project defines under the same prefix to this same set, and
		// one `--wpds-brand-color` of the project's own would otherwise pass for a
		// design system read, with every value judged tokenless against it.
		...(diagnostics.tokensKnown ? { tokens: tokenSet } : {}),
		// Scoped and suppressed here, where the scope and the comments are: the
		// finding a control becomes is written later, by the judge.
		...(liveControls ? { controls: liveControls } : {}),
	};
}

/** Whether a set of findings stops a turn, or fails `check`: any one of them at error severity. */
export const isBlocking = (findings: readonly Pick<Finding, 'severity'>[]): boolean =>
	findings.some((f) => f.severity === 'error');

/**
 * The findings with each repeat dropped, first one kept. Nesting and
 * multi-selector rules can legitimately reach the same declaration twice, and
 * two controls on one line can be judged the same redirect. Keyed on identity
 * AND display.
 *
 * Exported for `check --judge`, whose redirects are written after `analyze`
 * has returned and so never passed through it here.
 */
export function dedupe(findings: readonly Finding[]): Finding[] {
	const seen = new Set<string>();
	return findings.filter((f) => {
		const k = `${f.rule}|${f.file}|${f.line}|${f.code ?? ''}|${f.message}`;
		if (seen.has(k)) return false;
		seen.add(k);
		return true;
	});
}

/**
 * Rules that answer for the project rather than a file. Their finding is shown
 * at a file only so there is a line to open, and which file that is moves with
 * edits elsewhere and with a run's scope, so it stays out of the identity.
 */
const PROJECT_RULES: ReadonlySet<string> = new Set(['tokens/undelivered']);

/** Stable identity for baselining: survives reformatting and unrelated edits. */
export const findingKey = (f: Pick<Finding, 'rule' | 'file' | 'code' | 'message'>): string =>
	`${f.rule}|${PROJECT_RULES.has(f.rule) ? '<project>' : f.file}|${oneLine(String(f.code ?? f.message))}`;
