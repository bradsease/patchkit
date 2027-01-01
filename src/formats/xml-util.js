// Zero-dependency XML parsing and escaping helpers.
// Uses native browser DOMParser when available, with a pure-JS XML parser fallback
// so all format parsers and unit tests run identically in Node.js and browsers.

export function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function unescapeXml(str) {
  return str.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, entity) => {
    if (entity === 'amp') return '&';
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    if (entity === 'quot') return '"';
    if (entity === 'apos') return "'";
    if (entity.startsWith('#x')) return String.fromCodePoint(parseInt(entity.slice(2), 16));
    if (entity.startsWith('#')) return String.fromCodePoint(parseInt(entity.slice(1), 10));
    return `&${entity};`;
  });
}

function localNameOf(tagName) {
  const idx = tagName.indexOf(':');
  return idx >= 0 ? tagName.slice(idx + 1) : tagName;
}

/**
 * Lightweight node wrapper providing a uniform API over both browser DOM Elements
 * and our pure-JS fallback XML AST.
 */
class JsXmlElement {
  constructor(tagName, attrs) {
    this.tagName = tagName;
    this.localName = localNameOf(tagName);
    this.attrs = attrs;
    this.children = [];
    this._textParts = [];
  }

  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
  }

  get textContent() {
    if (this.children.length === 0) return this._textParts.join('');
    let out = this._textParts.join('');
    for (const c of this.children) out += c.textContent;
    return out;
  }
}

function parseXmlPure(xmlText) {
  const text = xmlText.replace(/^\uFEFF/, '');
  const len = text.length;
  let pos = 0;
  const stack = [];
  let root = null;

  const skipWs = () => {
    while (pos < len && /\s/.test(text[pos])) pos++;
  };

  while (pos < len) {
    const lt = text.indexOf('<', pos);
    if (lt === -1) {
      const rem = text.slice(pos);
      if (stack.length > 0 && rem.trim()) {
        stack[stack.length - 1]._textParts.push(unescapeXml(rem));
      } else if (rem.trim()) {
        throw new Error('Unexpected trailing text outside XML root element');
      }
      break;
    }

    if (lt > pos) {
      const chunk = text.slice(pos, lt);
      if (stack.length > 0) {
        stack[stack.length - 1]._textParts.push(unescapeXml(chunk));
      } else if (chunk.trim()) {
        throw new Error('Unexpected text before XML root element');
      }
    }

    pos = lt;

    // Comment
    if (text.startsWith('<!--', pos)) {
      const end = text.indexOf('-->', pos + 4);
      if (end === -1) throw new Error('Unterminated XML comment');
      pos = end + 3;
      continue;
    }

    // CDATA
    if (text.startsWith('<![CDATA[', pos)) {
      const end = text.indexOf(']]>', pos + 9);
      if (end === -1) throw new Error('Unterminated CDATA section');
      if (stack.length > 0) {
        stack[stack.length - 1]._textParts.push(text.slice(pos + 9, end));
      }
      pos = end + 3;
      continue;
    }

    // Processing instruction <?xml ...?>
    if (text.startsWith('<?', pos)) {
      const end = text.indexOf('?>', pos + 2);
      if (end === -1) throw new Error('Unterminated XML declaration');
      pos = end + 2;
      continue;
    }

    // DOCTYPE
    if (text.startsWith('<!DOCTYPE', pos) || text.startsWith('<!doctype', pos)) {
      const end = text.indexOf('>', pos + 9);
      if (end === -1) throw new Error('Unterminated DOCTYPE');
      pos = end + 1;
      continue;
    }

    // Closing tag
    if (text.startsWith('</', pos)) {
      const end = text.indexOf('>', pos + 2);
      if (end === -1) throw new Error('Unterminated closing XML tag');
      const closeName = text.slice(pos + 2, end).trim();
      const top = stack.pop();
      if (!top || top.tagName !== closeName) {
        throw new Error(`Mismatched closing tag </${closeName}>`);
      }
      pos = end + 1;
      continue;
    }

    // Opening tag
    pos++; // skip '<'
    const nameStart = pos;
    while (pos < len && !/[\s/>]/.test(text[pos])) pos++;
    const tagName = text.slice(nameStart, pos);
    if (!tagName || !/^[A-Za-z_][\w:.-]*$/.test(tagName)) {
      throw new Error('Malformed XML tag name');
    }

    const attrs = Object.create(null);
    let selfClosing = false;

    while (pos < len) {
      skipWs();
      if (pos >= len) throw new Error(`Unterminated tag <${tagName}>`);
      if (text[pos] === '>') {
        pos++;
        break;
      }
      if (text[pos] === '/' && text[pos + 1] === '>') {
        selfClosing = true;
        pos += 2;
        break;
      }

      const attrStart = pos;
      while (pos < len && !/[\s=/>]/.test(text[pos])) pos++;
      const attrName = text.slice(attrStart, pos);
      skipWs();
      if (text[pos] !== '=') throw new Error(`Expected '=' after attribute ${attrName}`);
      pos++;
      skipWs();
      const quote = text[pos];
      if (quote !== '"' && quote !== "'") {
        throw new Error(`Expected quoted value for attribute ${attrName}`);
      }
      pos++;
      const valStart = pos;
      const valEnd = text.indexOf(quote, valStart);
      if (valEnd === -1) throw new Error(`Unterminated attribute value for ${attrName}`);
      attrs[attrName] = unescapeXml(text.slice(valStart, valEnd));
      pos = valEnd + 1;
    }

    const el = new JsXmlElement(tagName, attrs);
    if (stack.length > 0) {
      stack[stack.length - 1].children.push(el);
    } else {
      if (root) throw new Error('Multiple root elements in XML document');
      root = el;
    }
    if (!selfClosing) {
      stack.push(el);
    }
  }

  if (stack.length > 0) {
    throw new Error(`Unclosed XML tag <${stack[stack.length - 1].tagName}>`);
  }
  if (!root) {
    throw new Error('Empty XML document');
  }
  return root;
}

/**
 * Parse XML string and return root element.
 * Works in both browsers (via DOMParser) and Node (via pure-JS parser).
 */
export function parseXmlRoot(xmlText) {
  if (!xmlText || !xmlText.trim()) {
    throw new Error('The file is empty.');
  }
  if (typeof DOMParser !== 'undefined') {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlText, 'application/xml');
    const parseErr = doc.getElementsByTagName('parsererror');
    if (parseErr && parseErr.length > 0) {
      throw new Error('The XML structure is broken or incomplete.');
    }
    if (!doc.documentElement) {
      throw new Error('The XML document has no root element.');
    }
    return doc.documentElement;
  }
  return parseXmlPure(xmlText);
}

/**
 * Get direct child elements matching a localName (case-insensitive optional).
 */
export function childElements(el, localName = null) {
  const result = [];
  const list = el.children || [];
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (!localName || c.localName === localName) {
      result.push(c);
    }
  }
  return result;
}

export function firstChild(el, localName) {
  const list = el.children || [];
  for (let i = 0; i < list.length; i++) {
    if (list[i].localName === localName) return list[i];
  }
  return null;
}

/**
 * Depth-first search for descendant elements matching localName.
 */
export function findDescendants(el, localName, out = []) {
  const list = el.children || [];
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (c.localName === localName) out.push(c);
    if (c.children && c.children.length > 0) {
      findDescendants(c, localName, out);
    }
  }
  return out;
}

export function childText(el, localName) {
  const c = firstChild(el, localName);
  return c ? c.textContent.trim() : null;
}
