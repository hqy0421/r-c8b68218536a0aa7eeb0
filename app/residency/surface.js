import { HeightIndex } from '../geometry/heights.js';
import {
  planWindow,
  snapshotAnchor,
  resolveAnchor,
  overlapAt,
  pageTarget,
  normalizeInsets,
} from '../geometry/window.js';
import { createBlock, inspectReading } from './block-view.js';
import { BoxObserver } from './measurement.js';

export class ReadingSurface {
  constructor(catalog, viewport, canvas, layer, onFrame) {
    this.catalog = catalog;
    this.viewport = viewport;
    this.canvas = canvas;
    this.layer = layer;
    this.onFrame = onFrame;
    this.expanded = new Set();
    this.nodes = new Map();
    this.heights = new HeightIndex(catalog, viewport.clientWidth, this.expanded);
    this.margin = 500;
    this.ticket = null;
    this.disposed = false;
    // Viewport-relative pixels covered by floating chrome (a toolbar laid over
    // the reading pane instead of taking a grid row). Measured from the live
    // DOM so growing the toolbar or injecting a cover bar is picked up.
    this.insets = { top: 0, bottom: 0 };
    this.toolbar =
      document.getElementById('reader-toolbar') ??
      document.querySelector('.reader-toolbar');
    this.occluderObserver = new ResizeObserver(() => this.schedule('inset'));
    if (this.toolbar) this.occluderObserver.observe(this.toolbar);
    this.reasons = new Set();
    this.counters = { commits: 0, mounted: 0, evicted: 0, corrections: 0, changed: 0 };
    this.observer = new BoxObserver(() => this.schedule('measure'));
    this.viewportObserver = new ResizeObserver(() => this.schedule('viewport'));
    this.viewportObserver.observe(viewport);
    this.scroll = () => this.schedule('scroll');
    viewport.addEventListener('scroll', this.scroll, { passive: true });
    this.commit(performance.now());
  }

  get anchor() {
    this.measureInsets();
    return snapshotAnchor(this.catalog, this.heights, this.viewport.scrollTop + this.insets.top);
  }

  // Measure how much of the scrollport's top/bottom edge is covered by chrome.
  // The app toolbar is the primary occluder; explicit data hooks and a hit-test
  // of the edge band also catch bars injected by a reading setup.
  measureInsets() {
    if (this.disposed || !this.viewport?.getBoundingClientRect) return this.insets;
    let rect;
    try {
      rect = this.viewport.getBoundingClientRect();
    } catch {
      return this.insets;
    }
    if (rect.width < 1 || rect.height < 1) return this.insets;
    let top = 0;
    let bottom = 0;
    const consider = element => {
      if (!element || !element.getBoundingClientRect || !element.isConnected) return;
      let box;
      try {
        box = element.getBoundingClientRect();
      } catch {
        return;
      }
      if (box.width < 2 || box.height < 2) return;
      if (box.top <= rect.top + 1 && box.bottom > rect.top + 1) {
        top = Math.max(top, Math.min(box.bottom, rect.bottom) - rect.top);
      }
      if (box.bottom >= rect.bottom - 1 && box.top < rect.bottom - 1) {
        bottom = Math.max(bottom, rect.bottom - Math.max(box.top, rect.top));
      }
    };
    try {
      consider(this.toolbar);
      for (const element of document.querySelectorAll('[data-reading-occluder]')) {
        consider(element);
      }
      const centerX = rect.left + rect.width / 2;
      for (const edgeY of [rect.top + 2, rect.bottom - 2]) {
        const stack = document.elementsFromPoint?.(centerX, edgeY) ?? [];
        for (const element of stack) {
          // Skip the scrollport itself and its layout ancestors (the reader
          // grid wraps the in-flow toolbar too), and skip reading content
          // inside the virtual layer. Only floating chrome that actually
          // overlaps the edge band is an occluder.
          if (element === this.viewport) continue;
          if (typeof element.contains === 'function' && element.contains(this.viewport)) continue;
          if (this.layer?.contains(element) || this.canvas?.contains(element)) continue;
          consider(element);
        }
      }
    } catch {
      return this.insets;
    }
    top = Math.max(0, Math.min(top, rect.height - 1));
    bottom = Math.max(0, Math.min(bottom, rect.height - top - 1));
    this.insets = { top: Math.round(top * 100) / 100, bottom: Math.round(bottom * 100) / 100 };
    return this.insets;
  }

  setInsets(next) {
    const insets = normalizeInsets(next);
    this.insets = {
      top: Math.min(insets.top, this.viewport.clientHeight - 1),
      bottom: Math.min(insets.bottom, this.viewport.clientHeight - insets.top - 1),
    };
    this.schedule('inset');
    return { ...this.insets };
  }

  setMargin(value) {
    if (!Number.isFinite(value) || value < 0 || value > 6000) return false;
    this.margin = value;
    this.schedule('margin');
    return true;
  }

  schedule(reason) {
    if (this.disposed) return;
    this.reasons.add(reason);
    if (this.ticket !== null) return;
    this.ticket = requestAnimationFrame(time => {
      this.ticket = null;
      this.commit(time);
    });
  }

  evict(key) {
    const node = this.nodes.get(key);
    this.observer.forget(node);
    node.remove();
    this.nodes.delete(key);
    this.counters.evicted++;
  }

  mount(entry) {
    const node = createBlock(entry, this.expanded.has(entry.key), (key, open) => {
      if (open) this.expanded.add(key);
      else this.expanded.delete(key);
      this.schedule('disclosure');
    });
    this.nodes.set(entry.key, node);
    this.observer.watch(node, entry.index, this.heights.epoch);
    this.counters.mounted++;
    return node;
  }

  reconcile(plan) {
    for (const key of this.nodes.keys()) {
      const index = this.catalog.find(key).index;
      if (index < plan.first || index > plan.last) this.evict(key);
    }
    let cursor = this.layer.firstElementChild;
    for (let index = plan.first; index <= plan.last; index++) {
      const entry = this.catalog.at(index);
      const node = this.nodes.get(entry.key) ?? this.mount(entry);
      if (node !== cursor) this.layer.insertBefore(node, cursor);
      cursor = node.nextElementSibling;
    }
    this.layer.style.transform = 'translateY(' + plan.before + 'px)';
  }

  updateExtent() {
    this.canvas.style.height = this.heights.total + 'px';
  }

  applyAnchor(anchor) {
    const result = resolveAnchor(
      this.catalog,
      this.heights,
      anchor,
      this.viewport.clientHeight,
      this.insets,
    );
    if (result.ok && Math.abs(result.top - this.viewport.scrollTop) > .75) {
      this.viewport.scrollTop = result.top;
      this.counters.corrections++;
    }
    return result;
  }

  commit(frameTime) {
    if (this.disposed) return;
    const start = performance.now();
    const reasons = Array.from(this.reasons);
    this.reasons.clear();
    const anchor = this.anchor;
    const width = this.viewport.clientWidth;
    let reset = false;
    if (width > 0 && width !== this.heights.width) {
      for (const key of this.nodes.keys()) this.evict(key);
      this.heights.reset(width, this.expanded);
      reset = true;
    }
    const changes = [];
    for (const sample of this.observer.take(this.heights.epoch)) {
      const change = this.heights.accept(sample.index, sample.height);
      if (change) changes.push(change);
    }
    this.counters.changed += changes.length;
    this.updateExtent();
    if ((reset || changes.length) && anchor) this.applyAnchor(anchor);
    this.plan = planWindow(this.heights, this.viewport.scrollTop, this.viewport.clientHeight, this.margin);
    this.reconcile(this.plan);
    this.counters.commits++;
    this.onFrame({
      time: start,
      frameTime,
      duration: performance.now() - start,
      reasons,
      changes: changes.length,
      resident: this.nodes.size,
      top: this.viewport.scrollTop,
    });
  }

  seek(anchor) {
    this.measureInsets();
    const result = resolveAnchor(
      this.catalog,
      this.heights,
      anchor,
      this.viewport.clientHeight,
      this.insets,
    );
    if (result.ok) {
      this.viewport.scrollTop = result.top;
      this.schedule('seek');
    }
    return result;
  }

  page(direction) {
    this.measureInsets();
    const before = this.viewport.scrollTop;
    const top = pageTarget(
      this.heights,
      before,
      this.viewport.clientHeight,
      direction,
      this.insets,
    );
    this.viewport.scrollTop = top;
    this.schedule('page');
    return { target: top, moved: Math.abs(top - before) > 0.5 };
  }

  position(key) {
    const entry = this.catalog.find(key);
    if (!entry) return null;
    return {
      resident: this.nodes.has(key),
      measured: Boolean(this.heights.known[entry.index]),
      height: this.heights.heights[entry.index],
      top: this.heights.top(entry.index),
      overlap: overlapAt(this.heights, entry.index, this.viewport.scrollTop, this.viewport.clientHeight),
    };
  }

  inspect() {
    const start = performance.now();
    this.measureInsets();
    const entries = [...this.layer.children].map(node => inspectReading(node, this.viewport));
    return {
      anchor: this.anchor,
      width: this.viewport.clientWidth,
      viewport: this.viewport.clientHeight,
      insets: { ...this.insets },
      readableHeight: Math.max(1, this.viewport.clientHeight - this.insets.top - this.insets.bottom),
      scrollTop: this.viewport.scrollTop,
      totalHeight: this.heights.total,
      epoch: this.heights.epoch,
      known: this.heights.measured,
      blocks: this.catalog.size,
      resident: entries.length,
      visible: entries.filter(entry => entry.visible > 0).length,
      dom: entries.reduce((sum, entry) => sum + entry.nodes, 0),
      entries,
      range: { ...this.plan },
      observer: this.observer.stats(),
      counters: { ...this.counters },
      layoutReadMs: performance.now() - start,
    };
  }

  dispose() {
    this.disposed = true;
    this.viewportObserver.disconnect();
    this.occluderObserver?.disconnect();
    this.viewport.removeEventListener('scroll', this.scroll);
    if (this.ticket !== null) cancelAnimationFrame(this.ticket);
    this.observer.close();
    this.nodes.clear();
    this.layer.replaceChildren();
    this.canvas.style.height = '0px';
  }
}
