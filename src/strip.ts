/**
 * Pure strip logic: settings shape, merging, and list edits.
 * No Obsidian imports, so it runs under plain node in the tests.
 */

/** One strip entry: a command id, with an optional icon that overrides the command's own. */
export interface StripItem { id: string; icon?: string }

/** When the strip shows at a bare cursor (nothing selected) in the editor. */
export type CursorStripMode = 'off' | 'empty-line' | 'any-line';
const CURSOR_STRIP_MODES: readonly CursorStripMode[] = ['off', 'empty-line', 'any-line'];

export interface ActionsSettings {
	showSelectionBar: boolean;
	cursorStrip: CursorStripMode;
	barGap: number;            // px between strip and text
	commands: StripItem[];     // in strip order
	[k: string]: unknown;      // keys written by other versions are kept as they are
}

export const DEFAULTS: ActionsSettings = { showSelectionBar: true, cursorStrip: 'empty-line', barGap: 30, commands: [] };

export const FALLBACK_ICON = 'square-terminal';

function isItem(x: unknown): x is StripItem {
	return !!x && typeof x === 'object' && typeof (x as StripItem).id === 'string' && !!(x as StripItem).id;
}

/** Saved data → settings. Every key we don't know about is kept, so saving never drops it. */
export function mergeSettings(loaded: unknown): ActionsSettings {
	const d = loaded && typeof loaded === 'object' && !Array.isArray(loaded) ? (loaded as Record<string, unknown>) : {};
	const commands = Array.isArray(d.commands)
		? d.commands.filter(isItem).map(c => (typeof c.icon === 'string' && c.icon ? { id: c.id, icon: c.icon } : { id: c.id }))
		: [];
	return {
		...d,
		showSelectionBar: typeof d.showSelectionBar === 'boolean' ? d.showSelectionBar : DEFAULTS.showSelectionBar,
		cursorStrip: CURSOR_STRIP_MODES.includes(d.cursorStrip as CursorStripMode) ? (d.cursorStrip as CursorStripMode) : DEFAULTS.cursorStrip,
		barGap: typeof d.barGap === 'number' && Number.isFinite(d.barGap) ? d.barGap : DEFAULTS.barGap,
		commands,
	};
}

/**
 * Should the strip show at a bare cursor? `lineText` is the cursor's line.
 * `typedSinceCursorMoved` is true while the cursor is where typing left it: in 'any-line' mode
 * the strip waits until the cursor is placed again, so it stays away while writing.
 */
export function cursorStripWanted(mode: CursorStripMode, lineText: string, typedSinceCursorMoved: boolean): boolean {
	if (mode === 'off') return false;
	if (lineText.trim() === '') return true;
	return mode === 'any-line' && !typedSinceCursorMoved;
}

/** Space kept between the pane's left edge and a strip in the margin (px). */
export const MARGIN_EDGE_PX = 4;

/**
 * Where the strip goes. Normally the left margin. When the margin cannot hold it (a phone, a
 * narrow pane) it would cover the start of the text below, so at a bare cursor on a blank line
 * it is laid out in a row on that line instead. A line with text has no free row: margin, as before.
 */
export function stripLayout(onBlankLine: boolean, paneLeft: number, textLeft: number, stripWidth: number): 'margin' | 'inline' {
	return onBlankLine && !marginFits(paneLeft, textLeft, stripWidth) ? 'inline' : 'margin';
}

/** Can the margin hold a strip of this width without covering the start of the text? */
export function marginFits(paneLeft: number, textLeft: number, stripWidth: number): boolean {
	return paneLeft + MARGIN_EDGE_PX + stripWidth <= textLeft;
}

/** Space kept between a strip and the top or bottom of the band it may use (px). */
export const BAND_EDGE_PX = 6;

/** A rectangle on screen (client coordinates). */
export interface Box { left: number; top: number; right: number; bottom: number }

/**
 * The part of a pane, top to bottom, where a strip can be seen and tapped. On a phone the app draws its
 * header, navigation bar and toolbar over the pane, and the status bar and the home indicator take the
 * screen's safe areas: a strip pinned to the pane's own edge would sit under them.
 * `covers` are the boxes of all of those; one that is not shown (an empty box) or not over the pane changes nothing.
 */
export function usableBand(pane: Box, covers: Box[]): { top: number; bottom: number } {
	let top = pane.top, bottom = pane.bottom;
	const middle = (pane.top + pane.bottom) / 2;
	for (const c of covers) {
		const overPane = c.bottom > c.top && c.right > c.left
			&& c.bottom > pane.top && c.top < pane.bottom && c.right > pane.left && c.left < pane.right;
		if (!overPane) continue;
		if ((c.top + c.bottom) / 2 < middle) top = Math.max(top, c.bottom);
		else bottom = Math.min(bottom, c.top);
	}
	return { top, bottom };
}

/**
 * A selection where the margin cannot hold the strip (a phone, a narrow pane): the strip is a row under the
 * last selected line, centred on the selection's end, so it covers neither the selected text nor its start.
 * With no room below it goes above the first line; a selection that fills the pane pins it to the bottom.
 * `first` and `last` are the boxes of the selection's start and end; `gap` clears the selection handles.
 */
export function rowPlacement(
	first: Box, last: Box, band: { top: number; bottom: number }, pane: { left: number; right: number },
	strip: { width: number; height: number }, gap: number,
): { top: number; left: number } {
	const below = last.bottom + gap, above = first.top - gap - strip.height;
	const fitsBelow = last.bottom >= band.top && below + strip.height <= band.bottom - BAND_EDGE_PX;
	const fitsAbove = first.top <= band.bottom && above >= band.top + BAND_EDGE_PX;
	const top = fitsBelow ? below : fitsAbove ? above : band.bottom - strip.height - BAND_EDGE_PX;
	const centre = fitsBelow || !fitsAbove ? last.left : first.left;
	const left = Math.max(pane.left + MARGIN_EDGE_PX, Math.min(centre - strip.width / 2, pane.right - strip.width - MARGIN_EDGE_PX));
	return { top, left };
}

/** Is any part of a line (its top and bottom on screen) inside the pane? A line scrolled out of the pane is not. */
export function lineInView(lineTop: number, lineBottom: number, paneTop: number, paneBottom: number): boolean {
	return lineBottom > paneTop && lineTop < paneBottom;
}

/** Match strip items against the command registry. Unknown ids are reported, not dropped. */
export function resolveStrip(
	items: StripItem[],
	known: Record<string, { name: string; icon?: string }>,
): { present: { id: string; name: string; icon: string }[]; missing: string[] } {
	const present: { id: string; name: string; icon: string }[] = [];
	const missing: string[] = [];
	for (const it of items) {
		const cmd = Object.prototype.hasOwnProperty.call(known, it.id) ? known[it.id] : undefined;
		if (!cmd) { missing.push(it.id); continue; }
		present.push({ id: it.id, name: cmd.name, icon: it.icon || cmd.icon || FALLBACK_ICON });
	}
	return { present, missing };
}

export function addItem(items: StripItem[], id: string): StripItem[] {
	return items.some(i => i.id === id) ? [...items] : [...items, { id }];
}

export function moveItem(items: StripItem[], from: number, to: number): StripItem[] {
	const out = [...items];
	const ok = (i: number) => Number.isInteger(i) && i >= 0 && i < out.length;
	if (!ok(from) || !ok(to)) return out;
	const [x] = out.splice(from, 1);
	out.splice(to, 0, x);
	return out;
}

export function removeItem(items: StripItem[], id: string): StripItem[] {
	return items.filter(i => i.id !== id);
}

/** Set (or, with an empty icon, clear) one item's icon override. */
export function setItemIcon(items: StripItem[], id: string, icon: string | undefined): StripItem[] {
	const v = icon?.trim();
	return items.map(i => (i.id !== id ? i : v ? { id: i.id, icon: v } : { id: i.id }));
}

/** An icon id as people read it: Obsidian lists Lucide icons as "lucide-<name>". */
export function iconName(id: string): string {
	return id.startsWith('lucide-') ? id.slice('lucide-'.length) : id;
}
