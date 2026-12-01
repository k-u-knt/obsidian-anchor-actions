import { setIcon, MarkdownView, Menu } from 'obsidian';
import { ViewPlugin, EditorView, ViewUpdate } from '@codemirror/view';
import type AnchorActionsPlugin from './main';
import { BAND_EDGE_PX, MARGIN_EDGE_PX, cursorStripWanted, lineInView, marginFits, rowPlacement, stripLayout, usableBand } from './strip';

/** How long the cursor rests on a spot before the strip shows there, so writing on does not flash it. */
const CURSOR_REST_MS = 350;
/** Inline layout: the strip starts this far right of the cursor, so the caret stays visible (px). */
const INLINE_CARET_GAP_PX = 12;
/** Row layout: the strip stays this far from the selection, clear of the touch selection handles (px). */
const ROW_GAP_PX = 16;
/** The bars Obsidian's mobile layout draws over a pane (see `usableBand`). */
const CHROME_SELECTOR = '.view-header, .mobile-navbar, .mobile-toolbar';

/**
 * The screen's safe areas (status bar and notch; home indicator) as boxes. Measured on an element,
 * because the variables hold `env(…)` on a real device.
 */
function safeAreas(doc: Document): { left: number; top: number; right: number; bottom: number }[] {
	const probe = doc.body.createDiv({ cls: 'anchor-actions-safe-areas' });
	const style = getComputedStyle(probe);
	const top = parseFloat(style.paddingTop) || 0, bottom = parseFloat(style.paddingBottom) || 0;
	probe.remove();
	const width = doc.documentElement.clientWidth, height = doc.documentElement.clientHeight;
	return [{ left: 0, top: 0, right: width, bottom: top }, { left: 0, top: height - bottom, right: width, bottom: height }];
}

/** The part of a pane where a strip can be seen and tapped. */
function bandOf(pane: DOMRect, doc: Document): { top: number; bottom: number } {
	const bars = Array.from(doc.querySelectorAll(CHROME_SELECTOR), el => el.getBoundingClientRect());
	return usableBand(pane, [...bars, ...safeAreas(doc)]);
}

/** Top of a strip in the margin whose first button is level with a line of this top and height. */
function levelWith(bar: HTMLElement, lineTop: number, lineHeight: number): number {
	const button = bar.firstElementChild?.getBoundingClientRect();
	return lineTop + Math.max(lineHeight, 16) / 2 - ((button?.height ?? 26) / 2 + 1);
}

/** Lay the strip out as a row for a selection the margin cannot hold, and place it (see `rowPlacement`). */
function placeRow(bar: HTMLElement, first: DOMRect | { left: number; top: number; right: number; bottom: number },
	last: { left: number; top: number; right: number; bottom: number }, band: { top: number; bottom: number }, pane: DOMRect) {
	bar.addClass('anchor-actions-row');
	const at = rowPlacement(first, last, band, pane, bar.getBoundingClientRect(), ROW_GAP_PX);
	bar.style.top = `${Math.round(at.top)}px`;
	bar.style.left = `${Math.round(at.left)}px`;
}


/** The canvas object behind a canvas view (internal API, so guarded). */
export function getCanvas(leafOrView: any): any | null {
	const view = leafOrView?.view ?? leafOrView;
	return view?.getViewType?.() === 'canvas' ? view.canvas ?? null : null;
}

interface ButtonSpec { label: string; icon: string; onClick: () => void; onContextMenu?: (e: MouseEvent) => void }

function makeButton(parent: HTMLElement, spec: ButtonSpec, cls: string) {
	const b = parent.createEl('button', { cls: `clickable-icon ${cls}`, attr: { 'aria-label': spec.label, 'data-tooltip-position': 'left', type: 'button' } });
	setIcon(b, spec.icon);
	// keep the selection (and editor focus) alive, so the command still sees it
	b.addEventListener('mousedown', e => e.preventDefault());
	b.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); spec.onClick(); });
	if (spec.onContextMenu) {
		const handler = spec.onContextMenu;
		b.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); handler(e); });
	}
	return b;
}

/**
 * One button per runnable strip command, in order, then "+".
 * `hide` runs before the command, so the strip is gone when the command opens anything.
 */
function fillStrip(plugin: AnchorActionsPlugin, parent: HTMLElement, cls: string, hide: () => void) {
	for (const c of plugin.stripButtons()) {
		makeButton(parent, {
			label: c.name,
			icon: c.icon,
			onClick: () => { hide(); plugin.runFromStrip(c.id); },
			onContextMenu: e => {
				const menu = new Menu();
				menu.addItem(i => i.setTitle('Change icon…').setIcon('image').onClick(() => { hide(); plugin.openIconPicker(c.id); }));
				if (plugin.hasCustomIcon(c.id)) {
					menu.addItem(i => i.setTitle('Use default icon').setIcon('rotate-ccw').onClick(() => { hide(); void plugin.setStripIcon(c.id, undefined); }));
				}
				menu.addItem(i => i.setTitle('Remove from strip').setIcon('trash-2').onClick(() => { hide(); void plugin.removeFromStrip(c.id); }));
				menu.showAtMouseEvent(e);
			},
		}, cls);
	}
	makeButton(parent, {
		label: 'Add a command to this strip',
		icon: 'plus',
		onClick: () => { hide(); plugin.openPicker(); },
	}, `${cls} anchor-actions-add`);
}

/**
 * Floating vertical icon strip in the left margin, level with the first
 * selected line (the formatting toolbar keeps the space above the selection),
 * or, with nothing selected, level with the cursor's line (see `cursorStripWanted`).
 */
export function selectionBarExtension(plugin: AnchorActionsPlugin) {
	return ViewPlugin.fromClass(class {
		bar: HTMLElement | null = null;
		barVersion = -1;
		/** Whether the bar was built at a bare cursor: its buttons are the commands that could run then. */
		barBare = false;
		dragging = false;
		frame = 0;
		/** True while the cursor is where typing left it (see `cursorStripWanted`). */
		typed = false;
		/** Bare cursor: the position the strip is shown for, the position a rest is being timed for, and its timer. */
		restedAt = -1;
		restPending = -1;
		restTimer = 0;
		private down = (e: PointerEvent) => { if (!this.bar?.contains(e.target as Node)) { this.dragging = true; this.hide(); } };
		private up = () => { if (this.dragging) { this.dragging = false; this.schedule(); } };
		private onScroll = () => this.schedule();

		constructor(readonly view: EditorView) {
			view.dom.addEventListener('pointerdown', this.down);
			view.dom.ownerDocument.addEventListener('pointerup', this.up);
			// a touch that turns into a scroll ends with pointercancel, not pointerup
			view.dom.ownerDocument.addEventListener('pointercancel', this.up);
			view.scrollDOM.addEventListener('scroll', this.onScroll, { passive: true });
		}

		update(u: ViewUpdate) {
			if (u.docChanged) this.typed = true;
			else if (u.selectionSet) this.typed = false;
			if (u.selectionSet || u.docChanged || u.geometryChanged || u.focusChanged || u.viewportChanged) this.schedule();
		}

		schedule() {
			cancelAnimationFrame(this.frame);
			this.frame = requestAnimationFrame(() => this.render());
		}

		hide() { this.bar?.remove(); this.bar = null; }

		/**
		 * True for the active note's own editor. Editors inside it (a table cell, a canvas card, an embed)
		 * start empty and have no margin, so the bare-cursor strip is not for them.
		 */
		private isNoteEditor(): boolean {
			const editor = plugin.app.workspace.getActiveViewOfType(MarkdownView)?.editor as { cm?: unknown } | undefined;
			return editor?.cm === this.view;
		}

		private clearRest() {
			window.clearTimeout(this.restTimer);
			this.restTimer = 0;
			this.restedAt = this.restPending = -1;
		}

		/**
		 * Nothing selected: true once the cursor has rested where the strip is wanted.
		 * Until then it times the rest (once per position) and the strip stays hidden.
		 */
		private cursorRested(head: number): boolean {
			if (!this.isNoteEditor() || !cursorStripWanted(plugin.settings.cursorStrip, this.view.state.doc.lineAt(head).text, this.typed)) {
				this.clearRest();
				return false;
			}
			if (this.restedAt === head) return true;
			if (this.restPending !== head) {
				this.clearRest();
				this.restPending = head;
				this.restTimer = window.setTimeout(() => {
					this.restTimer = 0;
					this.restPending = -1;
					this.restedAt = head;
					this.render();
				}, CURSOR_REST_MS);
			}
			return false;
		}

		render() {
			const v = this.view;
			const sel = v.state.selection.main;
			if (this.dragging || !v.hasFocus) { this.clearRest(); return this.hide(); }
			if (sel.empty) {
				if (!this.cursorRested(sel.head)) return this.hide();
			} else {
				this.clearRest();
				if (!plugin.settings.showSelectionBar) return this.hide();
			}
			const coords = v.coordsAtPos(sel.from, 1) ?? v.coordsAtPos(sel.from);
			if (!coords) return this.hide();

			const scroller = v.scrollDOM.getBoundingClientRect();
			const band = bandOf(scroller, v.dom.ownerDocument);
			// a selection scrolled away keeps its strip pinned to the pane; a bare cursor scrolled away has none
			if (sel.empty && !lineInView(coords.top, coords.bottom, band.top, band.bottom)) return this.hide();

			// strip edited meanwhile, or built for the other case (a command may run only with a selection)
			if (this.bar && (this.barVersion !== plugin.stripVersion || this.barBare !== sel.empty)) this.hide();
			if (!this.bar) {
				this.bar = v.dom.ownerDocument.body.createDiv({ cls: 'anchor-actions-bar' });
				this.barVersion = plugin.stripVersion;
				this.barBare = sel.empty;
				fillStrip(plugin, this.bar, 'anchor-actions-btn', () => this.hide());
			}
			const content = v.contentDOM.getBoundingClientRect();
			const lineHeight = Math.max(coords.bottom - coords.top, 16);
			const onBlankLine = sel.empty && v.state.doc.lineAt(sel.head).text.trim() === '';
			// measured as a column first: that width decides whether the margin can hold it
			this.bar.removeClass('anchor-actions-inline');
			this.bar.removeClass('anchor-actions-row');
			let barRect = this.bar.getBoundingClientRect();
			let top: number, left: number;
			if (stripLayout(onBlankLine, scroller.left, content.left, barRect.width) === 'inline') {
				this.bar.addClass('anchor-actions-inline');
				barRect = this.bar.getBoundingClientRect();
				top = coords.top + lineHeight / 2 - barRect.height / 2;
				left = Math.min(coords.left + INLINE_CARET_GAP_PX, scroller.right - barRect.width - MARGIN_EDGE_PX);
			} else if (!sel.empty && !marginFits(scroller.left, content.left, barRect.width)) {
				// a selection on a phone or in a narrow pane: in the margin the strip would cover the text
				const end = v.coordsAtPos(sel.to, -1) ?? v.coordsAtPos(sel.to) ?? coords;
				return placeRow(this.bar, coords, end, band, scroller);
			} else {
				top = levelWith(this.bar, coords.top, lineHeight);
				left = content.left - barRect.width - plugin.settings.barGap;
			}
			// start scrolled out of view: pin to the top of the pane, below the app's own bars
			top = Math.max(band.top + BAND_EDGE_PX, Math.min(top, band.bottom - barRect.height - BAND_EDGE_PX));
			left = Math.max(scroller.left + MARGIN_EDGE_PX, left);
			this.bar.style.top = `${Math.round(top)}px`;
			this.bar.style.left = `${Math.round(left)}px`;
		}

		destroy() {
			cancelAnimationFrame(this.frame);
			this.clearRest();
			this.view.dom.removeEventListener('pointerdown', this.down);
			this.view.dom.ownerDocument.removeEventListener('pointerup', this.up);
			this.view.dom.ownerDocument.removeEventListener('pointercancel', this.up);
			this.view.scrollDOM.removeEventListener('scroll', this.onScroll);
			this.hide();
		}
	});
}

/**
 * Reading view: the same strip, driven by the DOM selection
 * (there is no CodeMirror editor in Reading view).
 */
export class ReadingSelectionBar {
	private bar: HTMLElement | null = null;
	private barVersion = -1;
	private frame = 0;
	private dragging = false;

	constructor(private plugin: AnchorActionsPlugin) {}

	/** wire up with plugin.registerDomEvent so everything is removed on unload */
	attach(doc: Document) {
		this.plugin.registerDomEvent(doc, 'selectionchange', () => this.schedule());
		this.plugin.registerDomEvent(doc, 'pointerdown', e => {
			if (this.bar?.contains(e.target as Node)) return;
			this.dragging = true; this.hide();
		});
		const release = () => { if (this.dragging) { this.dragging = false; this.schedule(); } };
		this.plugin.registerDomEvent(doc, 'pointerup', release);
		// a touch that turns into a scroll ends with pointercancel, not pointerup
		this.plugin.registerDomEvent(doc, 'pointercancel', release);
		this.plugin.registerDomEvent(doc, 'scroll', () => { if (this.bar) this.schedule(); }, { capture: true, passive: true });
	}

	schedule() {
		cancelAnimationFrame(this.frame);
		this.frame = requestAnimationFrame(() => this.render());
	}

	hide() { this.bar?.remove(); this.bar = null; }

	/** The active note's rendered preview element, when it is in Reading view. */
	private previewEl(): HTMLElement | null {
		const v = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
		if (!v || v.getMode() !== 'preview') return null;
		const root: HTMLElement | undefined = (v as any).previewMode?.containerEl;
		const el = root?.classList.contains('markdown-preview-view') ? root : (root ?? v.contentEl).querySelector('.markdown-preview-view');
		return (el as HTMLElement | null) ?? null;
	}

	/** A non-empty selection inside the preview, but not inside the Properties box. */
	private selectedRange(preview: HTMLElement): Range | null {
		const sel = window.getSelection();
		if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
		const range = sel.getRangeAt(0);
		const inside = (n: Node | null) => {
			if (!n || !preview.contains(n)) return false;
			const el = n instanceof Element ? n : n.parentElement;
			return !el?.closest('.metadata-container');
		};
		return inside(sel.anchorNode) && inside(sel.focusNode) ? range : null;
	}

	private render() {
		const preview = this.previewEl();
		const range = preview ? this.selectedRange(preview) : null;
		if (!preview || !range || this.dragging || !this.plugin.settings.showSelectionBar) return this.hide();
		const rects = range.getClientRects();
		const r = rects.length ? rects[0] : range.getBoundingClientRect();
		if (!r || (!r.width && !r.height)) return this.hide();

		if (this.bar && this.barVersion !== this.plugin.stripVersion) this.hide();
		if (!this.bar) {
			this.bar = document.body.createDiv({ cls: 'anchor-actions-bar' });
			this.barVersion = this.plugin.stripVersion;
			fillStrip(this.plugin, this.bar, 'anchor-actions-btn', () => this.hide());
		}
		const scroller = preview.getBoundingClientRect();
		const sizer = preview.querySelector('.markdown-preview-sizer') as HTMLElement | null;
		const contentLeft = (sizer ?? preview).getBoundingClientRect().left;
		const band = bandOf(scroller, document);
		this.bar.removeClass('anchor-actions-row');
		const barRect = this.bar.getBoundingClientRect();
		if (!marginFits(scroller.left, contentLeft, barRect.width)) {
			const end = rects.length ? rects[rects.length - 1] : r;
			return placeRow(this.bar, r, { left: end.right, top: end.top, right: end.right, bottom: end.bottom }, band, scroller);
		}
		let top = levelWith(this.bar, r.top, r.height);
		top = Math.max(band.top + BAND_EDGE_PX, Math.min(top, band.bottom - barRect.height - BAND_EDGE_PX));
		const left = Math.max(scroller.left + MARGIN_EDGE_PX, contentLeft - barRect.width - this.plugin.settings.barGap);
		this.bar.style.top = `${Math.round(top)}px`;
		this.bar.style.left = `${Math.round(left)}px`;
	}

	unload() { cancelAnimationFrame(this.frame); this.hide(); }
}

/**
 * Canvas: add the strip's icons to the canvas's own floating selection menu
 * (the bar that appears above selected cards). Internal DOM, so guarded.
 */
export class CanvasMenuPatcher {
	private observers = new Map<HTMLElement, MutationObserver>();

	constructor(private plugin: AnchorActionsPlugin) {}

	scan() {
		for (const [root, obs] of this.observers) {
			if (!root.isConnected) { obs.disconnect(); this.observers.delete(root); }
		}
		this.plugin.app.workspace.iterateAllLeaves(leaf => {
			const view: any = leaf.view;
			if (!getCanvas(view)) return;
			const root: HTMLElement = view.containerEl;
			if (this.observers.has(root)) return;
			let pending = 0;
			const obs = new MutationObserver(() => {
				cancelAnimationFrame(pending);
				pending = requestAnimationFrame(() => this.ensure(view));
			});
			obs.observe(root, { childList: true, subtree: true });
			this.observers.set(root, obs);
			this.ensure(view);
		});
	}

	private ensure(view: any) {
		const menu: HTMLElement | null = view.containerEl?.querySelector('.canvas-menu') ?? null;
		const canvas = getCanvas(view);
		if (!menu || !canvas || !canvas.selection?.size) return;
		if (menu.querySelector('.anchor-actions-canvas-btn')) return;
		menu.createDiv({ cls: 'anchor-actions-canvas-sep' });
		// the canvas menu stays open after a click; Obsidian redraws it when the selection changes
		fillStrip(this.plugin, menu, 'anchor-actions-canvas-btn', () => {});
		// The canvas centred the menu, and kept it inside the canvas, before these buttons made it wider:
		// have it place the menu again (without rebuilding it), or the buttons end up off screen on a phone.
		try { canvas.menu?.render?.(false); } catch (e) { console.warn('[anchor-actions] canvas menu', e); }
	}

	private clear() {
		document.querySelectorAll('.anchor-actions-canvas-btn, .anchor-actions-canvas-sep').forEach(el => el.remove());
	}

	refresh() {
		// re-render buttons after the strip changed
		// (removing them also wakes each canvas's observer, which redraws them)
		this.clear();
		this.scan();
	}

	unload() {
		this.observers.forEach(o => o.disconnect());
		this.observers.clear();
		this.clear();
	}
}
