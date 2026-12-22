// Standalone hooks have no package loader. Parse literal TOML data, including
// quoted/dotted keys, nested tables, inline tables and multiline arrays. Stop
// on unsupported syntax instead of scanning for plausible server fragments.
export function parseMcpToml(text, check) {
  const table = () => Object.create(null);
  const root = table(), declared = new Set(), lists = new Set(), inline = new Set();
  let pos = 0, current = root;
  function requireSyntax(ok) {
    if (!ok) throw new Error('Invalid TOML');
  }
  function take(token) {
    if (!text.startsWith(token, pos)) return false;
    pos += token.length;
    return true;
  }
  function match(pattern) {
    pattern.lastIndex = pos;
    const value = text.match(pattern)?.[0] ?? '';
    pos += value.length;
    return value;
  }
  function space(lines = false) {
    do {
      match(/[ \t]*/y);
      if (lines && text[pos] === '#') match(/#[^\n]*/y);
    } while (lines && (take('\r\n') || take('\n')));
  }
  function string(key = false) {
    const quote = text[pos++];
    const multi = !key && take(quote + quote);
    if (multi) match(/\r?\n/y);
    let value = '';
    while (pos < text.length) {
      if (!(pos % 4096)) check();
      if (take(multi ? quote.repeat(3) : quote)) {
        if (multi && take(quote)) value += take(quote) ? quote + quote : quote;
        return value;
      }
      const c = text[pos++];
      if (c === '\\' && quote === '"') {
        if (multi && match(/[ \t]*\r?\n[ \t\r\n]*/y)) continue;
        const escape = text[pos++];
        if (escape === 'u' || escape === 'U') {
          const hex = match(escape === 'u' ? /[\da-fA-F]{4}/y : /[\da-fA-F]{8}/y);
          requireSyntax(hex);
          value += String.fromCodePoint(parseInt(hex, 16));
        } else {
          requireSyntax(escape && 'btnfr"\\'.includes(escape));
          value += JSON.parse('"\\' + escape + '"');
        }
      } else {
        requireSyntax(c >= ' ' || c === '\t' || (multi && (c === '\r' || c === '\n')));
        value += c;
      }
    }
    requireSyntax(false);
  }
  function keys() {
    const path = [];
    do {
      space();
      const name = text[pos] === '"' || text[pos] === "'" ? string(true) : match(/[\w-]+/y);
      requireSyntax(name && path.length < 64);
      path.push(name);
      space();
    } while (take('.'));
    return path;
  }
  function descend(parent, path) {
    for (const key of path) {
      let child = parent[key] ??= table();
      if (lists.has(child)) child = child.at(-1);
      requireSyntax(child && Object.getPrototypeOf(child) === null && !inline.has(child));
      parent = child;
    }
    return parent;
  }
  function assign(parent, depth) {
    const path = keys(), name = path.pop();
    const target = descend(parent, path);
    requireSyntax(!Object.hasOwn(target, name) && take('='));
    space();
    target[name] = value(depth);
  }
  function value(depth) {
    check();
    requireSyntax(depth < 48);
    if (text[pos] === '"' || text[pos] === "'") return string();
    if (text[pos] === '[' || text[pos] === '{') {
      const array = text[pos++] === '[', result = array ? [] : table(), end = array ? ']' : '}';
      space(array);
      while (text[pos] !== end) {
        if (array) result.push(value(depth + 1));
        else assign(result, depth + 1);
        space(array);
        if (text[pos] === end) break;
        requireSyntax(take(','));
        space(array);
        requireSyntax(array || text[pos] !== end);
      }
      pos++;
      if (!array) inline.add(result);
      return result;
    }
    const token = match(/[^\s,#\]}]+/y);
    if (token === 'true' || token === 'false') return token === 'true';
    requireSyntax(/^[+-]?(?:\d(?:_?\d)*(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d+)?|inf|nan)$/.test(token)
      || /^\d{4}-\d\d-\d\d(?:[Tt][\d:.+Zz-]+)?$/.test(token));
    return Number(token.replaceAll('_', ''));
  }

  space(true);
  while (pos < text.length) {
    check();
    if (take('[')) {
      const list = take('['), path = keys(), name = path.pop();
      requireSyntax(take(list ? ']]' : ']'));
      const parent = descend(root, path);
      if (list) {
        if (!Object.hasOwn(parent, name)) lists.add(parent[name] = []);
        requireSyntax(lists.has(parent[name]));
        parent[name].push(current = table());
      } else {
        requireSyntax(!lists.has(parent[name]));
        current = descend(parent, [name]);
        requireSyntax(!declared.has(current));
        declared.add(current);
      }
    } else assign(current, 0);
    space();
    requireSyntax(pos === text.length || '#\r\n'.includes(text[pos]));
    space(true);
  }
  return root;
}
