/** Shared with Captain titles. Only visible text is considered, never hrefs or field values. */
export function plainLabel(value: string, limit: number): string | undefined {
  const text = value.replace(/\s+/gu, ' ').replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, '').trim();
  if (!text) return;
  // Check before truncating. Keep the role, order and task state when a label is withheld.
  const candidate = text.normalize('NFKC');
  if (/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|ar_key_|AKIA|AIza)[\w-]{12,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|-----BEGIN [\w ]*PRIVATE KEY-----/iu.test(candidate)
      || /\b(?:bearer\s+[\w+./=-]{12,}|(?:password|api[_ -]?key|(?:(?:access|refresh|auth)[_ -]?)?token|client[_ -]?secret|secret|authorization|cookie)\s*[:=]\s*\S+)|:\/\/[^\s/:]+:[^\s/]+@/iu.test(candidate)) return '[hidden]';
  return Array.from(text).slice(0, limit).join('').trim();
}

interface View {
  width: number;
  height: number;
  outline: { role: string; text: string }[];
}

const WORLD = 7624;

// These functions run in Chromium's isolated world. No page or server strings
// become code. Keep the cleanup closure in that world, never on the page.
function inspect(label: typeof plainLabel, action: 'prepare' | 'verify' | 'restore') {
  const state = window as Window & { capture?: { valid(): boolean; restore(): void } };
  if (action === 'verify') return state.capture?.valid() === true;
  state.capture?.restore();
  delete state.capture;
  if (action === 'restore') return;
  const { innerWidth: width, innerHeight: height, scrollX, scrollY } = window;
  if (!document.body || document.visibilityState !== 'visible' || !width || !height || width > 100000 || height > 100000) return;
  const roots: (Document | ShadowRoot)[] = [];
  const frames = new Map<HTMLIFrameElement, Document | null>();
  const masks = new Set<Element>();
  const undo: (() => void)[] = [];
  const privateSelector = 'input,textarea,select,[contenteditable]:not([contenteditable="false" i]),[data-private],[data-sensitive]';
  let changed = false;
  // A private node can appear in the compositor's frame and disappear again
  // before verification. Inspect both sides of each mutation, including those
  // still queued. Ordinary text replacements and public styles are harmless.
  function affectsMasks(node: Node): boolean {
    if (node.nodeType !== 1) return false;
    const el = node as Element;
    return masks.has(el) || !!el.shadowRoot || el.matches(privateSelector) || el.matches('iframe,frame');
  }
  function checkChanges(records: MutationRecord[]) {
    for (const record of records) {
      if (changed) return;
      if (record.type === 'attributes') {
        const el = record.target as Element;
        changed = masks.has(el) || frames.has(el as HTMLIFrameElement) ||
          ['contenteditable', 'data-private', 'data-sensitive'].includes(record.attributeName || '');
      } else {
        for (const node of [...record.addedNodes, ...record.removedNodes]) {
          if (affectsMasks(node) || (node.nodeType === 1 && [...(node as Element).querySelectorAll('*')].some(affectsMasks))) {
            changed = true;
            return;
          }
        }
      }
    }
  }
  const observer = new MutationObserver(checkChanges);
  const valid = () => {
    checkChanges(observer.takeRecords());
    if (changed || width !== innerWidth || height !== innerHeight ||
        scrollX !== window.scrollX || scrollY !== window.scrollY || document.visibilityState !== 'visible') return false;
    for (const [frame, doc] of frames) if (frame.contentDocument !== doc) return false;
    for (const el of masks) {
      const style = getComputedStyle(el);
      if (!el.isConnected || style.display === 'contents' || (style.display !== 'none' && style.opacity !== '0')) return false;
    }
    // Attaching a new shadow root need not produce a mutation record.
    for (const root of roots) {
      if ('designMode' in root && root.designMode === 'on') return false;
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot && !roots.includes(el.shadowRoot)) return false;
        if (el.matches(privateSelector) && !masks.has(el)) return false;
      }
    }
    return true;
  };
  state.capture = { valid, restore() {
    observer.disconnect();
    for (const restore of undo.reverse()) restore();
  } };

  // Walk each tree independently, including open components and accessible
  // subframes. A frame whose document we cannot inspect is masked as a unit.
  function collect(root: Document | ShadowRoot) {
    roots.push(root);
    for (const el of root.querySelectorAll('*')) {
      if (el.matches(privateSelector)) masks.add(el);
      if (el.shadowRoot) collect(el.shadowRoot);
      if (el.matches('iframe,frame')) {
        const frame = el as HTMLIFrameElement;
        const doc = frame.contentDocument;
        frames.set(frame, doc);
        if (doc) collect(doc);
        else masks.add(frame);
      }
    }
  }
  collect(document);
  // Opacity preserves layout and covers a field's entire composited subtree,
  // including UA-painted selections and password reveal buttons.
  for (const el of masks) {
    const { style } = el as HTMLElement;
    if (!style) return;
    for (const [key, value] of [['transition-property', 'none'], ['opacity', '0']]) {
      const old = style.getPropertyValue(key);
      const priority = style.getPropertyPriority(key);
      undo.push(() => {
        if (style.getPropertyValue(key) !== value || style.getPropertyPriority(key) !== 'important') return;
        if (old) style.setProperty(key, old, priority);
        else style.removeProperty(key);
      });
      style.setProperty(key, value, 'important');
    }
  }
  for (const root of roots) {
    if ('designMode' in root && root.designMode === 'on') return;
    observer.observe(root, { subtree: true, attributes: true, childList: true });
  }
  if (!valid()) return;

  const outline: View['outline'] = [];
  const roles: Record<string, string> = {
    H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading', H5: 'heading', H6: 'heading',
    LI: 'listitem', A: 'link', BUTTON: 'button', LABEL: 'input', TD: 'cell', TH: 'cell',
    NAV: 'navigation', DIALOG: 'dialog',
  };
  let bytes = 2;
  let group: Element | undefined;
  let fragments = '';
  let full = false;
  function flush() {
    const text = label(fragments, 200);
    fragments = '';
    if (!text || !group || full) return;
    const item = { role: roles[group.tagName] || 'text', text };
    bytes += new TextEncoder().encode(JSON.stringify(item)).length + (outline.length ? 1 : 0);
    if (bytes <= 16384) outline.push(item);
    full = bytes > 16384 || outline.length >= 200;
  }
  // Visit rendered text nodes once, in composed order. Inline descendants
  // retain the semantics of their containing button, heading, link or label.
  function visit(el: Element, owner?: Element) {
    if (full || masks.has(el) || el.matches('script,style,template,noscript,iframe,frame,svg title,svg desc')) return;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.opacity === '0' || style.contentVisibility === 'hidden') return;
    const block = !style.display.startsWith('inline') && style.display !== 'contents';
    const target = owner && roles[owner.tagName] && !roles[el.tagName] ? owner
      : roles[el.tagName] || block || !owner ? el : owner;
    const assigned = el.localName === 'slot' ? (el as HTMLSlotElement).assignedNodes({ flatten: true }) : [];
    const children = assigned.length ? assigned : (el.shadowRoot || el).childNodes;
    for (const child of children) {
      if (full) return;
      if (child.nodeType === 1) visit(child as Element, target);
      if (child.nodeType !== 3 || style.visibility !== 'visible') continue;
      const range = document.createRange();
      range.selectNodeContents(child);
      if (![...range.getClientRects()].some(r => r.width && r.height && r.bottom > 0 && r.right > 0 && r.left < width && r.top < height)) continue;
      if (target !== group) { flush(); group = target; }
      fragments += child.nodeValue || '';
    }
  }
  if (!masks.has(document.documentElement)) visit(document.body);
  flush();
  return { width, height, outline };
}

function encode(image: Electron.NativeImage) {
  // Re-encode only the captured bitmap, with no file metadata or original bytes.
  if (image.isEmpty()) return;
  const { width, height } = image.getSize();
  if (!width || !height) return;
  const density = Math.max(1, ...image.getScaleFactors());
  for (const side of [2000, 1440, 1024, 720, 480]) {
    const scale = Math.min(1, side / (Math.max(width, height) * density));
    const frame = image.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) });
    const bytes = frame.toJPEG(80);
    if (bytes.length && bytes.length <= 524288) return { mime_type: 'image/jpeg' as const, data: bytes.toString('base64') };
  }
}

export async function capturePreview(guest: Electron.WebContents, valid: () => boolean) {
  const scan = (action: 'prepare' | 'verify' | 'restore') => guest.executeJavaScriptInIsolatedWorld(WORLD,
    [{ code: '(' + inspect.toString() + ')(' + plainLabel.toString() + ',' + JSON.stringify(action) + ')' }]);
  // The caller's validity check includes its deadline and latches navigation.
  // Only a failed mask check permits a fresh attempt on this same document.
  for (let attempt = 0; attempt <= 3 && valid(); attempt++) {
    try {
      const view: View | undefined = await scan('prepare');
      if (!valid()) return;
      if (!view) continue;
      const painted = await guest.executeJavaScriptInIsolatedWorld(WORLD, [{ code: `
        new Promise(resolve => {
          const timeout = setTimeout(() => resolve(false), 1500);
          requestAnimationFrame(() => requestAnimationFrame(() => {
            clearTimeout(timeout);
            resolve(true);
          }));
        })` }]);
      if (!painted || !valid()) return;
      if (!await scan('verify')) continue;
      if (!valid()) return;
      const frame = await guest.capturePage();
      if (!valid()) return;
      if (!await scan('verify')) continue;
      if (!valid()) return;
      const image = encode(frame);
      return image && { ...view, image };
    } finally {
      if (!guest.isDestroyed()) await scan('restore').catch(() => undefined);
    }
  }
}
