export function clamp(value, low, high) {
  return Math.max(low, Math.min(value, Math.max(low, high)));
}

// Occluding chrome (for example a toolbar floating over the top edge of the
// reading pane) shrinks the band of document pixels the reader can actually
// see. Insets are viewport-relative pixels: `top` covers the upper edge and
// `bottom` the lower edge. A plain number is accepted as the top inset so the
// older positional call shape keeps working.
export function normalizeInsets(insets) {
  if (insets == null) return { top: 0, bottom: 0 };
  if (typeof insets === 'number') {
    return { top: Math.max(0, Number.isFinite(insets) ? insets : 0), bottom: 0 };
  }
  const top = Number(insets.top ?? insets.topInset ?? 0);
  const bottom = Number(insets.bottom ?? insets.bottomInset ?? 0);
  return {
    top: Math.max(0, Number.isFinite(top) ? top : 0),
    bottom: Math.max(0, Number.isFinite(bottom) ? bottom : 0),
  };
}

export function readableHeight(rawViewport, insets = 0) {
  const viewport = Math.max(1, Number(rawViewport) || 1);
  const { top, bottom } = normalizeInsets(insets);
  return Math.max(1, viewport - top - bottom);
}

// Keep a few lines of the previous readable screen in common so a page turn
// never jumps over text that was hidden behind the occluding toolbar.
export function pageOverlap(readable) {
  return Math.min(84, Math.round(Math.max(1, readable) / 5));
}

export function pageStep(rawViewport, insets = 0, overlap = pageOverlap(readableHeight(rawViewport, insets))) {
  const readable = readableHeight(rawViewport, insets);
  return Math.max(1, readable - Math.max(0, Math.min(overlap, readable - 1)));
}

export function snapshotAnchor(catalog, heights, scrollTop) {
  const pixel = clamp(scrollTop, 0, heights.total - 0.01);
  const index = heights.locate(pixel);
  const entry = catalog.at(index);
  if (!entry) return null;
  return {
    ...catalog.identity,
    key: entry.key,
    offset: pixel - heights.top(index),
  };
}

export function resolveAnchor(catalog, heights, anchor, viewport, insets = 0) {
  if (!anchor || anchor.manual !== catalog.manual.id) {
    return { ok: false, reason: 'different manual' };
  }
  if (anchor.edition !== catalog.manual.edition) {
    return { ok: false, reason: 'different edition' };
  }
  const entry = catalog.find(anchor.key);
  if (!entry || !Number.isFinite(anchor.offset)) {
    return { ok: false, reason: 'missing reading position' };
  }
  const { top: topInset, bottom: bottomInset } = normalizeInsets(insets);
  const offset = clamp(anchor.offset, 0, heights.heights[entry.index] - .01);
  const anchorPixel = heights.top(entry.index) + offset;
  // The anchor is the first line of the *readable* band, not the very top of
  // the scrollport: shift the scroll position up by the top occlusion so the
  // restored line lands below a taller toolbar instead of under it.
  const requested = anchorPixel - topInset;
  const top = clamp(requested, 0, heights.total - viewport);
  return {
    ok: true,
    key: entry.key,
    index: entry.index,
    top,
    offset,
    anchorPixel,
    insetTop: topInset,
    insetBottom: bottomInset,
    limited: Math.abs(top - requested) > 1,
    measured: Boolean(heights.known[entry.index]),
  };
}

export function planWindow(heights, rawTop, rawViewport, margin) {
  const viewport = Math.max(1, rawViewport);
  const total = heights.total;
  const top = clamp(rawTop, 0, total - viewport);
  const bottom = Math.min(total, top + viewport);
  const pad = Math.max(0, margin);
  const first = heights.locate(Math.max(0, top - pad));
  const last = heights.locate(Math.min(total, bottom + pad) - .001);
  return {
    first,
    last,
    firstVisible: heights.locate(top),
    lastVisible: heights.locate(bottom - .001),
    top,
    bottom,
    before: heights.top(first),
    after: Math.max(0, total - heights.top(last + 1)),
    total,
  };
}

export function overlapAt(heights, index, scrollTop, viewport) {
  const start = heights.top(index);
  const end = start + heights.heights[index];
  return Math.max(0, Math.min(end, scrollTop + viewport) - Math.max(start, scrollTop));
}

export function pageTarget(heights, current, viewport, direction, insets = 0) {
  const H = Math.max(1, Number(viewport) || 1);
  const { top: topInset, bottom: bottomInset } = normalizeInsets(insets);
  const readable = Math.max(1, H - topInset - bottomInset);
  const overlap = pageOverlap(readable);
  const step = Math.max(1, readable - overlap);
  return clamp(current + Math.sign(direction) * step, 0, heights.total - H);
}
