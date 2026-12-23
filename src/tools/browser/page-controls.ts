export interface PageControl {
  index: number;
  role: string;
  name: string;
  placeholder: string;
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
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth && style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) !== 0 && !element.closest('[inert],[aria-hidden="true"]');
  };
  const elements = Array.from(document.querySelectorAll('input:not([type="hidden"]):not([type="password"]),textarea,select,button,a[href],[role="button"],[role="textbox"],[role="combobox"],[contenteditable="true"]')).filter(visible).slice(0, 200);
  const describe = (element, index) => {
    const tag = element.tagName.toLowerCase();
    const type = (element.getAttribute('type') || '').toLowerCase();
    const role = element.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'button' || ['submit', 'button', 'reset'].includes(type) ? 'button' : tag === 'select' ? 'combobox' : ['checkbox', 'radio'].includes(type) ? type : 'textbox');
    const labelledBy = (element.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).map(id => document.getElementById(id)?.textContent || '').join(' ').trim();
    const placeholder = element.getAttribute('placeholder') || '';
    const label = element.labels ? Array.from(element.labels).map(item => item.textContent || '').join(' ').trim() : '';
    const name = element.getAttribute('aria-label') || labelledBy || label || placeholder || element.getAttribute('title') || (['button', 'link'].includes(role) ? (element.innerText || '').trim() : '') || element.getAttribute('name') || '';
    const value = 'value' in element ? String(element.value) : element.isContentEditable ? element.textContent || '' : undefined;
    const enabled = !element.disabled && element.getAttribute('aria-disabled') !== 'true';
    const bounds = element.getBoundingClientRect();
    const rect = { x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.round(bounds.width), height: Math.round(bounds.height) };
    const href = tag === 'a' ? element.href : undefined;
    const fingerprint = JSON.stringify([tag, element.id, element.getAttribute('name'), type, role, name, placeholder, href, rect, value === undefined ? null : value.length <= 2000 ? value : ['long-value', value.length]]);
    return { index, role, name: name.slice(0, 200), placeholder: placeholder.slice(0, 200), ...(value !== undefined ? { value: value.slice(0, 2000) } : {}), ...(href ? { href } : {}), rect, enabled, fingerprint };
  };
  if (request.action === 'read') {
    const controls = elements.map(describe).sort((left, right) => left.rect.y - right.rect.y || left.rect.x - right.rect.x || left.index - right.index).map((control, index) => ({ ...control, visualOrder: index + 1 }));
    const media = Array.from(document.querySelectorAll('video,audio')).filter(visible).slice(0, 5).map(element => ({ paused: element.paused, ended: element.ended, currentTime: element.currentTime, readyState: element.readyState }));
    return { url: location.href, title: document.title, documentId: performance.timeOrigin, text: (document.body?.innerText || '').slice(0, 12000), controls, media };
  }
  if (location.href !== request.url) throw new Error('The page changed. Read browser controls again before acting.');
  if (performance.timeOrigin !== request.documentId) throw new Error('The document or tab changed. Read browser controls again before acting.');
  const element = elements[request.index];
  if (!element || describe(element, request.index).fingerprint !== request.fingerprint) throw new Error('The control changed. Read browser controls again before acting.');
  const control = describe(element, request.index);
  if (!control.enabled || element.readOnly || element.getAttribute('aria-readonly') === 'true') throw new Error('The selected control is disabled or read-only.');
  if (request.action === 'fill') {
    if (typeof request.text !== 'string' || request.text.length > 2000) throw new Error('Text must contain at most 2000 characters.');
    if (!['textbox', 'combobox', 'searchbox'].includes(control.role) || !['INPUT', 'TEXTAREA'].includes(element.tagName) && !element.isContentEditable) throw new Error('The selected control is not a supported text field.');
    if (String('value' in element ? element.value : element.textContent || '').length > 2000) throw new Error('This field contains too much existing text to replace through this tool.');
    element.focus();
    if (document.activeElement !== element) throw new Error('Could not focus the selected field. No text was changed.');
    if (element.isContentEditable) element.textContent = request.text;
    else {
      const prototype = element.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, request.text);
    }
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
    if (!element.isConnected || document.activeElement !== element) throw new Error('The field was replaced or lost focus. Inspect the page before continuing.');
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
