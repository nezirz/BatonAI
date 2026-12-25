export interface PageControl {
  index: number;
  role: string;
  name: string;
  placeholder: string;
  visibleText?: string;
  value?: string;
  enabled: boolean;
  fingerprint: string;
  href?: string;
  rect: { x: number; y: number; width: number; height: number };
  visualOrder?: number;
}

export interface PageObservation {
  url: string;
  title: string;
  text: string;
  documentId: number;
  media: Array<{ paused: boolean; ended: boolean; currentTime: number; readyState: number }>;
  controls: PageControl[];
}

export const PAGE_CONTROL_SCRIPT = String.raw`function(request) {
  if (!['http:', 'https:'].includes(location.protocol)) throw new Error('Browser controls only support ordinary HTTP and HTTPS pages.');
  const pageUrl = new URL(location.href);
  if (pageUrl.username || pageUrl.password) throw new Error('Pages with embedded credentials are not supported.');
  const visible = element => {
    const rect = element.getBoundingClientRect();
    const view = element.ownerDocument.defaultView;
    if (!rect.width || !rect.height || rect.bottom <= 0 || rect.right <= 0 || rect.top >= view.innerHeight || rect.left >= view.innerWidth) return false;
    for (let node = element; node; node = node.parentElement || node.getRootNode().host) {
      const style = view.getComputedStyle(node);
      if (style.visibility !== 'visible' || Number(style.opacity) === 0 || node.matches('[inert],[aria-hidden="true"]')) return false;
    }
    return true;
  };
  // Check the painted target through each shadow boundary and embedding frame.
  const reachable = element => {
    const rect = element.getBoundingClientRect();
    const view = element.ownerDocument.defaultView;
    const left = Math.max(0, rect.left), top = Math.max(0, rect.top);
    const width = Math.min(rect.right, view.innerWidth) - left;
    const height = Math.min(rect.bottom, view.innerHeight) - top;
    return [[.5,.5],[.2,.5],[.8,.5],[.5,.2],[.5,.8]].some(([fx,fy]) => {
      let x = left + width * fx, y = top + height * fy;
      for (let node = element; node;) {
        const root = node.getRootNode();
        const hit = root.elementFromPoint(x, y);
        if (!hit || !node.contains(hit)) return false;
        if (root.host) { node = root.host; continue; }
        node = root.defaultView.frameElement;
        if (node) {
          const box = node.getBoundingClientRect();
          x += box.left + node.clientLeft;
          y += box.top + node.clientTop;
        }
      }
      return true;
    });
  };
  const selector = 'input,textarea,select,button,a[href],summary,[role="button"],[role="link"],[role="textbox"],[role="searchbox"],[role="combobox"],[role="tab"],[role="menuitem"],[role="option"],[role="switch"],[role="checkbox"],[contenteditable]:not([contenteditable="false"]),[tabindex][onclick]';
  const elements = [];
  const collect = (root, offsetX, offsetY, path, depth) => {
    if (depth > 12) return;
    for (const element of root.querySelectorAll('*')) {
      if (element.shadowRoot) collect(element.shadowRoot, offsetX, offsetY, path.concat(['shadow', element.id, element.localName]), depth + 1);
      if (element.tagName === 'IFRAME' && visible(element)) {
        const doc = element.contentDocument;
        if (!doc || !doc.defaultView) continue;
        const box = element.getBoundingClientRect();
        const frameUrl = new URL(doc.URL);
        if (frameUrl.username || frameUrl.password || !['http:', 'https:', 'about:'].includes(frameUrl.protocol)) continue;
        collect(doc, offsetX + box.left + element.clientLeft, offsetY + box.top + element.clientTop,
          path.concat(['frame', element.id, doc.URL, doc.defaultView.performance.timeOrigin, box.width, box.height]), depth + 1);
        continue;
      }
      if (!element.matches(selector) || typeof element.click !== 'function') continue;
      if (element.tagName === 'INPUT' && ['hidden','password','file'].includes(element.type)) continue;
      if (!visible(element) || !reachable(element)) continue;
      elements.push({element, offsetX, offsetY, path});
    }
  };
  collect(document, 0, 0, [], 0);
  const describe = ({element, offsetX, offsetY, path}, index) => {
    const tag = element.tagName.toLowerCase();
    const type = (element.getAttribute('type') || '').toLowerCase();
    const role = element.getAttribute('role') || (tag === 'a' ? 'link' : ['button','summary'].includes(tag) || (!['input','textarea','select'].includes(tag) && element.hasAttribute('onclick')) || ['submit', 'button', 'reset','image'].includes(type) ? 'button' : tag === 'select' ? 'combobox' : ['checkbox', 'radio'].includes(type) ? type : 'textbox');
    const labelledBy = (element.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).map(id => element.getRootNode().getElementById(id)?.textContent || '').join(' ').trim();
    const placeholder = element.getAttribute('placeholder') || element.getAttribute('aria-placeholder') || element.getAttribute('data-placeholder') || '';
    const label = element.labels ? Array.from(element.labels).map(item => item.textContent || '').join(' ').trim() : '';
    const caption = role === 'textbox' || role === 'searchbox' || element.isContentEditable ? '' :
      (tag === 'input' && role === 'button' ? element.value : '') || element.innerText || element.getAttribute('alt') ||
      element.querySelector('img[alt]')?.alt || element.querySelector('svg title')?.textContent || element.querySelector('[aria-label]')?.getAttribute('aria-label');
    const name = [labelledBy, element.getAttribute('aria-label'), label, placeholder, caption, element.title, element.getAttribute('name'), element.id]
      .map(text => (text || '').replace(/\s+/g, ' ').trim()).find(Boolean) || '';
    const visibleText = (caption || '').replace(/\s+/g, ' ').trim();
    const value = 'value' in element ? String(element.value) : element.isContentEditable ? element.textContent || '' : undefined;
    const enabled = !element.matches(':disabled') && !element.closest('[aria-disabled="true"]');
    const bounds = element.getBoundingClientRect();
    const rect = { x: Math.round(bounds.x + offsetX), y: Math.round(bounds.y + offsetY), width: Math.round(bounds.width), height: Math.round(bounds.height) };
    const href = tag === 'a' ? element.href : undefined;
    const fingerprint = JSON.stringify([path, tag, element.id, element.getAttribute('name'), type, role, name, visibleText, placeholder, href, rect, value === undefined ? null : value.length <= 2000 ? value : ['long-value', value.length]]);
    return { index, role, ...(visibleText && visibleText !== name ? { visibleText: visibleText.slice(0, 200) } : {}), name: name.slice(0, 200), placeholder: placeholder.slice(0, 200), ...(value !== undefined ? { value: value.slice(0, 2000) } : {}), ...(href ? { href } : {}), rect, enabled, fingerprint };
  };
  if (request.action === 'read') {
    const controls = elements.map(describe).sort((left, right) => left.rect.y - right.rect.y || left.rect.x - right.rect.x || left.index - right.index).map((control, index) => ({ ...control, visualOrder: index + 1 }));
    const query = (request.query || '').trim().toLowerCase();
    const matches = query ? controls.filter(c => [c.name, c.visibleText || '', c.placeholder, c.role].some(s => s.toLowerCase().includes(query))) : controls;
    const priority = c => ['textbox','searchbox','combobox'].includes(c.role) ? 0 : c.role === 'link' ? 2 : 1;
    const selected = matches.length <= 200 ? matches : matches.sort((a,b) => priority(a)-priority(b)).slice(0,200).sort((a,b) => a.visualOrder-b.visualOrder);
    const media = Array.from(document.querySelectorAll('video,audio')).filter(visible).slice(0, 5).map(element => ({ paused: element.paused, ended: element.ended, currentTime: element.currentTime, readyState: element.readyState }));
    return { url: location.href, title: document.title, documentId: performance.timeOrigin, text: (document.body?.innerText || '').slice(0, query ? 800 : 12000), controls: selected, media };
  }
  if (location.href !== request.url) throw new Error('The page changed. Read browser controls again before acting.');
  if (performance.timeOrigin !== request.documentId) throw new Error('The document or tab changed. Read browser controls again before acting.');
  const entry = elements[request.index];
  const element = entry?.element;
  if (!element || describe(entry, request.index).fingerprint !== request.fingerprint) throw new Error('The control changed. Read browser controls again before acting.');
  const control = describe(entry, request.index);
  if (!control.enabled || element.readOnly || element.getAttribute('aria-readonly') === 'true') throw new Error('The selected control is disabled or read-only.');
  if (request.action === 'fill') {
    if (typeof request.text !== 'string' || request.text.length > 2000) throw new Error('Text must contain at most 2000 characters.');
    if (!['textbox', 'combobox', 'searchbox'].includes(control.role) || !['INPUT', 'TEXTAREA'].includes(element.tagName) && !element.isContentEditable) throw new Error('The selected control is not a supported text field.');
    if (String('value' in element ? element.value : element.textContent || '').length > 2000) throw new Error('This field contains too much existing text to replace through this tool.');
    element.focus();
    if (element.getRootNode().activeElement !== element) throw new Error('Could not focus the selected field. No text was changed.');
    if (!element.isConnected || element.matches(':disabled,[aria-readonly="true"]') || element.closest('[aria-disabled="true"]') || !visible(element) || !reachable(element) || describe(entry, request.index).fingerprint !== request.fingerprint || element.disabled || element.readOnly) throw new Error('Field changed during focus. Read controls again.');
    if (element.isContentEditable) {
      if (element.querySelector('input,button,textarea,select,[contenteditable="false"]')) throw new Error('This editor contains other controls. Use a specific field.');
      element.textContent = request.text;
    }
    else {
      const view = element.ownerDocument.defaultView;
      const prototype = element.tagName === 'TEXTAREA' ? view.HTMLTextAreaElement.prototype : view.HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, request.text);
    }
    element.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertReplacementText', data: request.text }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
    if (!element.isConnected || element.getRootNode().activeElement !== element) throw new Error('The field was replaced or lost focus. Inspect the page before continuing.');
    const actual = element.isContentEditable ? element.textContent : element.value;
    if (actual !== request.text) throw new Error('The field did not retain the requested value. Inspect it before retrying.');
    return { filled: true, verified: true, value: actual, url: location.href, notice: 'Field value verified. The form has not been submitted.' };
  }
  if (request.action === 'click') {
    element.click();
    return { clicked: true, url: location.href, notice: 'Click dispatched once. Read the page again to verify the outcome before another action.' };
  }
  throw new Error('Unsupported browser control action.');
}`;
