// Lightweight zero-dependency XML DOM helpers used by format tests to validate
// emitted GPX and TCX element structure and XSD child ordering.

function unescapeXml(str) {
  return str.replace(
    /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g,
    (_, entity) => {
      if (entity === 'amp') return '&';
      if (entity === 'lt') return '<';
      if (entity === 'gt') return '>';
      if (entity === 'quot') return '"';
      if (entity === 'apos') return "'";
      if (entity.startsWith('#x')) {
        return String.fromCodePoint(parseInt(entity.slice(2), 16));
      }
      if (entity.startsWith('#')) {
        return String.fromCodePoint(parseInt(entity.slice(1), 10));
      }
      return `&${entity};`;
    },
  );
}

function localNameOf(tagName) {
  const idx = tagName.indexOf(':');
  return idx >= 0 ? tagName.slice(idx + 1) : tagName;
}

class JsXmlElement {
  constructor(tagName, attrs) {
    this.tagName = tagName;
    this.localName = localNameOf(tagName);
    this.attrs = attrs;
    this.children = [];
    this._textParts = [];
  }

  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attrs, name)
      ? this.attrs[name]
      : null;
  }

  get textContent() {
    if (this.children.length === 0) return this._textParts.join('');
    let out = this._textParts.join('');
    for (const c of this.children) out += c.textContent;
    return out;
  }
}

export function parseXmlRoot(xmlText) {
  if (!xmlText || !xmlText.trim()) {
    throw new Error('The file is empty.');
  }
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

    if (text.startsWith('<!--', pos)) {
      const end = text.indexOf('-->', pos + 4);
      if (end === -1) throw new Error('Unterminated XML comment');
      pos = end + 3;
      continue;
    }

    if (text.startsWith('<![CDATA[', pos)) {
      const end = text.indexOf(']]>', pos + 9);
      if (end === -1) throw new Error('Unterminated CDATA section');
      if (stack.length > 0) {
        stack[stack.length - 1]._textParts.push(text.slice(pos + 9, end));
      }
      pos = end + 3;
      continue;
    }

    if (text.startsWith('<?', pos)) {
      const end = text.indexOf('?>', pos + 2);
      if (end === -1) throw new Error('Unterminated XML declaration');
      pos = end + 2;
      continue;
    }

    if (
      text.startsWith('<!DOCTYPE', pos) ||
      text.startsWith('<!doctype', pos)
    ) {
      const end = text.indexOf('>', pos + 9);
      if (end === -1) throw new Error('Unterminated DOCTYPE');
      pos = end + 1;
      continue;
    }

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

    pos++;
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
      if (text[pos] !== '=') {
        throw new Error(`Expected '=' after attribute ${attrName}`);
      }
      pos++;
      skipWs();
      const quote = text[pos];
      if (quote !== '"' && quote !== "'") {
        throw new Error(`Expected quoted value for attribute ${attrName}`);
      }
      pos++;
      const valStart = pos;
      const valEnd = text.indexOf(quote, valStart);
      if (valEnd === -1) {
        throw new Error(`Unterminated attribute value for ${attrName}`);
      }
      attrs[attrName] = unescapeXml(text.slice(valStart, valEnd));
      pos = valEnd + 1;
    }

    const el = new JsXmlElement(tagName, attrs);
    if (stack.length > 0) {
      stack[stack.length - 1].children.push(el);
    } else {
      if (root !== null)
        throw new Error('Multiple root elements in XML document');
      root = el;
    }
    if (!selfClosing) {
      stack.push(el);
    }
  }

  if (stack.length > 0) {
    throw new Error(`Unclosed XML tag <${stack[stack.length - 1].tagName}>`);
  }
  if (root === null) {
    throw new Error('Empty XML document');
  }
  return root;
}

export function childElements(el, localName = null) {
  const result = [];
  const list = el.children || [];
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (localName === null || c.localName === localName) {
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
