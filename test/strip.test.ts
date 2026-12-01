import assert from 'node:assert/strict';
import { DEFAULTS, mergeSettings, resolveStrip, addItem, moveItem, removeItem, setItemIcon, iconName, cursorStripWanted, stripLayout, lineInView, marginFits, usableBand, rowPlacement } from '../src/strip';

let n = 0;
function t(name: string, fn: () => void) { fn(); n++; console.log('ok -', name); }
const ids = (xs: { id: string }[]) => xs.map(x => x.id);

t('mergeSettings keeps unknown keys from older versions', () => {
	const links = { a: 1 }, actions = { reminder: {} }, enabled = { x: true };
	const s = mergeSettings({ links, actions, enabled, barGap: 40 });
	assert.equal(s.barGap, 40);
	assert.equal(s.showSelectionBar, true);
	assert.deepEqual(s.commands, []);
	assert.deepEqual(s.links, { a: 1 });
	assert.deepEqual(s.actions, { reminder: {} });
	assert.deepEqual(s.enabled, { x: true });
});

t('mergeSettings(null) gives the defaults', () => {
	assert.deepEqual(mergeSettings(null), DEFAULTS);
	assert.deepEqual(DEFAULTS, { showSelectionBar: true, cursorStrip: 'empty-line', barGap: 30, commands: [] });
});

t('mergeSettings does not share the default commands array', () => {
	const s = mergeSettings(undefined);
	s.commands.push({ id: 'x' });
	assert.deepEqual(DEFAULTS.commands, []);
});

t('mergeSettings drops malformed command entries', () => {
	const s = mergeSettings({ commands: [{ id: 'a' }, 'b', null, { id: 'c', icon: 'star' }, { icon: 'x' }] });
	assert.deepEqual(s.commands, [{ id: 'a' }, { id: 'c', icon: 'star' }]);
	assert.deepEqual(mergeSettings({ commands: 'oops' }).commands, []);
});

t('resolveStrip splits present and missing, with icon overrides', () => {
	const r = resolveStrip([{ id: 'a' }, { id: 'gone' }, { id: 'b', icon: 'star' }], { a: { name: 'A', icon: 'link' }, b: { name: 'B' } });
	assert.deepEqual(r.present, [{ id: 'a', name: 'A', icon: 'link' }, { id: 'b', name: 'B', icon: 'star' }]);
	assert.deepEqual(r.missing, ['gone']);
});

t('resolveStrip falls back to square-terminal', () => {
	const r = resolveStrip([{ id: 'b' }], { b: { name: 'B' } });
	assert.deepEqual(r.present, [{ id: 'b', name: 'B', icon: 'square-terminal' }]);
	assert.deepEqual(r.missing, []);
});

t('addItem appends without duplicates', () => {
	assert.equal(addItem([{ id: 'a' }], 'a').length, 1);
	assert.deepEqual(ids(addItem([{ id: 'a' }], 'b')), ['a', 'b']);
});

t('moveItem reorders and ignores out-of-range', () => {
	const xs = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
	assert.deepEqual(ids(moveItem(xs, 2, 0)), ['c', 'a', 'b']);
	assert.deepEqual(ids(xs), ['a', 'b', 'c']);
	const same = moveItem(xs, 0, 3);
	assert.deepEqual(ids(same), ['a', 'b', 'c']);
	assert.notEqual(same, xs);
	assert.deepEqual(ids(moveItem(xs, -1, 1)), ['a', 'b', 'c']);
});

t('removeItem removes only the matching id', () => {
	assert.deepEqual(ids(removeItem([{ id: 'a' }, { id: 'b' }, { id: 'c' }], 'b')), ['a', 'c']);
	assert.deepEqual(ids(removeItem([{ id: 'a' }], 'z')), ['a']);
});

t('setItemIcon sets, replaces and clears the override for one item only', () => {
	const xs = [{ id: 'a' }, { id: 'b', icon: 'star' }];
	const set = setItemIcon(xs, 'a', 'bell');
	assert.deepEqual(set, [{ id: 'a', icon: 'bell' }, { id: 'b', icon: 'star' }]);
	assert.deepEqual(xs, [{ id: 'a' }, { id: 'b', icon: 'star' }]);
	assert.deepEqual(setItemIcon(xs, 'b', undefined), [{ id: 'a' }, { id: 'b' }]);
	assert.deepEqual(setItemIcon(xs, 'b', '  '), [{ id: 'a' }, { id: 'b' }]);
	assert.deepEqual(setItemIcon(xs, 'zzz', 'bell'), xs);
});

t('iconName drops the lucide- prefix', () => {
	assert.equal(iconName('lucide-alarm-clock'), 'alarm-clock');
	assert.equal(iconName('star'), 'star');
	assert.equal(iconName('my-pack-lucide-x'), 'my-pack-lucide-x');
});

t('mergeSettings reads cursorStrip and falls back to empty-line', () => {
	assert.equal(mergeSettings(null).cursorStrip, 'empty-line');
	assert.equal(mergeSettings({ cursorStrip: 'off' }).cursorStrip, 'off');
	assert.equal(mergeSettings({ cursorStrip: 'any-line' }).cursorStrip, 'any-line');
	assert.equal(mergeSettings({ cursorStrip: 'sideways' }).cursorStrip, 'empty-line');
	assert.equal(mergeSettings({ cursorStrip: 3 }).cursorStrip, 'empty-line');
});

t('cursorStripWanted: off never, empty-line on blank lines, any-line unless typing', () => {
	assert.equal(cursorStripWanted('off', '', false), false);
	assert.equal(cursorStripWanted('empty-line', '', false), true);
	assert.equal(cursorStripWanted('empty-line', ' \t ', true), true);
	assert.equal(cursorStripWanted('empty-line', 'text', false), false);
	assert.equal(cursorStripWanted('empty-line', '- ', false), false);
	assert.equal(cursorStripWanted('any-line', 'text', false), true);
	assert.equal(cursorStripWanted('any-line', 'text', true), false);
	assert.equal(cursorStripWanted('any-line', '', true), true);
});

t('stripLayout: in the margin when it fits, in a row on a blank line when it does not', () => {
	// wide margin: text starts at 300, a 34 px strip fits left of it
	assert.equal(stripLayout(true, 0, 300, 34), 'margin');
	// exactly fits: 4 px from the pane edge, then the strip, then the text
	assert.equal(stripLayout(true, 0, 38, 34), 'margin');
	// phone: text starts at 24, the strip would cover it
	assert.equal(stripLayout(true, 0, 24, 34), 'inline');
	assert.equal(stripLayout(true, 100, 124, 34), 'inline');
	// a line with text has no free row: the strip stays in the margin, as for a selection
	assert.equal(stripLayout(false, 0, 24, 34), 'margin');
});

t('lineInView: a line scrolled out of the pane is not in view', () => {
	assert.equal(lineInView(120, 140, 100, 600), true);
	assert.equal(lineInView(590, 610, 100, 600), true);    // partly visible at the bottom
	assert.equal(lineInView(90, 110, 100, 600), true);     // partly visible at the top
	assert.equal(lineInView(-900, -880, 100, 600), false); // scrolled above
	assert.equal(lineInView(80, 100, 100, 600), false);    // just above
	assert.equal(lineInView(600, 620, 100, 600), false);   // just below
});

t('marginFits: the strip fits when it ends before the text starts', () => {
	assert.equal(marginFits(0, 38, 34), true);     // 4 px edge + 34 px strip = 38
	assert.equal(marginFits(0, 24, 34), false);    // phone: text starts at 24
	assert.equal(marginFits(0, 60, 52), true);     // tablet, 44 px touch buttons
});

t('usableBand: the pane itself when nothing is drawn over it', () => {
	// desktop: the view header sits above the pane, not over it
	const header = { left: 0, top: 60, right: 800, bottom: 100 };
	assert.deepEqual(usableBand({ left: 0, top: 100, right: 800, bottom: 700 }, [header]), { top: 100, bottom: 700 });
});

t('usableBand: a phone keeps the strip below the floating header and above the navbar', () => {
	const pane = { left: 0, top: 0, right: 400, bottom: 850 };
	const header = { left: 0, top: 59, right: 400, bottom: 104 };
	const navbar = { left: 58, top: 774, right: 342, bottom: 818 };
	assert.deepEqual(usableBand(pane, [header, navbar]), { top: 104, bottom: 774 });
});

t('usableBand: with the bars hidden, the status bar and home indicator areas stay free', () => {
	const pane = { left: 0, top: 0, right: 400, bottom: 850 };
	const statusArea = { left: 0, top: 0, right: 400, bottom: 59 }, homeArea = { left: 0, top: 816, right: 400, bottom: 850 };
	assert.deepEqual(usableBand(pane, [statusArea, homeArea]), { top: 59, bottom: 816 });
	// something that is not shown has an empty box and changes nothing
	assert.deepEqual(usableBand(pane, [{ left: 0, top: 0, right: 0, bottom: 0 }]), { top: 0, bottom: 850 });
});

t('rowPlacement: a row under the last selected line, centred on the selection end', () => {
	const band = { top: 104, bottom: 774 }, pane = { left: 0, right: 400 }, strip = { width: 200, height: 50 };
	const first = { left: 60, top: 300, right: 60, bottom: 320 }, last = { left: 220, top: 348, right: 220, bottom: 368 };
	assert.deepEqual(rowPlacement(first, last, band, pane, strip, 16), { top: 384, left: 120 });
});

t('rowPlacement: kept inside the pane sideways', () => {
	const band = { top: 104, bottom: 774 }, pane = { left: 0, right: 400 }, strip = { width: 200, height: 50 };
	const at = (x: number) => ({ left: x, top: 300, right: x, bottom: 320 });
	assert.equal(rowPlacement(at(30), at(30), band, pane, strip, 16).left, 4);
	assert.equal(rowPlacement(at(390), at(390), band, pane, strip, 16).left, 196);
});

t('rowPlacement: above the first line when there is no room below', () => {
	const band = { top: 104, bottom: 774 }, pane = { left: 0, right: 400 }, strip = { width: 200, height: 50 };
	const first = { left: 100, top: 700, right: 100, bottom: 720 }, last = { left: 150, top: 724, right: 150, bottom: 744 };
	assert.deepEqual(rowPlacement(first, last, band, pane, strip, 16), { top: 634, left: 4 });
});

t('rowPlacement: a selection that fills the pane pins the row to the bottom of the band', () => {
	const band = { top: 104, bottom: 774 }, pane = { left: 0, right: 400 }, strip = { width: 200, height: 50 };
	const first = { left: 100, top: -500, right: 100, bottom: -480 }, last = { left: 150, top: 1500, right: 150, bottom: 1520 };
	assert.equal(rowPlacement(first, last, band, pane, strip, 16).top, 718);
});

console.log(`\n${n} tests passed`);
