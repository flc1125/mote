import { tokenizer, TokenType } from '@csstools/css-tokenizer';
import { Parser } from 'htmlparser2';

type Visit = (value: string, kind?: 'link' | 'base' | 'unresolved') => void;

// Consume tokens as a stream. Escapes are already decoded by the CSS tokenizer.
// A quoted url() is a function and a string, an unquoted one is a URL token.
export function cssReferences(css: string, visit: Visit) {
  const unresolved = () => visit('', 'unresolved');
  const stream = tokenizer({ css }, { onParseError: unresolved });
  let expectingString = false;
  while (!stream.endOfFile()) {
    const token = stream.nextToken();
    const type = token[0];
    if (type === TokenType.Whitespace || type === TokenType.Comment) continue;
    if (type === TokenType.URL || (type === TokenType.String && expectingString)) {
      visit(token[4].value);
    } else if (type === TokenType.BadURL || type === TokenType.BadString) {
      unresolved();
    }
    expectingString =
      (type === TokenType.AtKeyword && token[4].value.toLowerCase() === 'import') ||
      (type === TokenType.Function && token[4].value.toLowerCase() === 'url');
  }
}

// Commas inside the URL (notably data: URLs) are part of the candidate.
// The descriptor ends at a comma outside parentheses.
function srcset(value: string, visit: Visit) {
  let i = 0;
  while (i < value.length) {
    while (i < value.length && /[,\t\n\f\r ]/.test(value[i]!)) i++;
    const start = i;
    while (i < value.length && !/[\t\n\f\r ]/.test(value[i]!)) i++;
    let end = i;
    while (end > start && value[end - 1] === ',') end--;
    if (end > start) visit(value.slice(start, end));
    if (end < i) continue;
    let depth = 0;
    while (i < value.length) {
      const c = value[i++];
      if (c === ',' && depth === 0) break;
      if (c === '(') depth++;
      if (c === ')' && depth > 0) depth--;
    }
  }
}

const sources = new Set([
  'script',
  'img',
  'source',
  'video',
  'audio',
  'track',
  'iframe',
  'embed',
  'input',
]);
const resources = new Set([
  'stylesheet',
  'icon',
  'preload',
  'modulepreload',
  'apple-touch-icon',
  'manifest',
  'prefetch',
]);

export function htmlReferences(html: string, visit: Visit) {
  // The document base applies to the whole page, including earlier attributes.
  if (/<base[\s/>]/i.test(html)) {
    let found = false;
    let templateDepth = 0;
    new Parser({
      onopentag(name, attrs) {
        if (name === 'template') templateDepth++;
        if (!found && templateDepth === 0 && name === 'base' && attrs.href !== undefined) {
          found = true;
          visit(attrs.href, 'base');
        }
      },
      onclosetag(name) {
        if (name === 'template') templateDepth--;
      },
    }).end(html);
  }
  let style = false;
  new Parser({
    onopentag(name, attrs) {
      style = name === 'style';
      if (sources.has(name) && attrs.src !== undefined) visit(attrs.src);
      if (name === 'object' && attrs.data !== undefined) visit(attrs.data);
      if (name === 'video' && attrs.poster !== undefined) visit(attrs.poster);
      if ((name === 'a' || name === 'area') && attrs.href !== undefined) visit(attrs.href, 'link');
      if (
        name === 'link' &&
        attrs.rel
          ?.toLowerCase()
          .split(/\s+/)
          .some((r) => resources.has(r))
      ) {
        if (attrs.href !== undefined) visit(attrs.href);
        if (attrs.imagesrcset) srcset(attrs.imagesrcset, visit);
      }
      if ((name === 'img' || name === 'source') && attrs.srcset) srcset(attrs.srcset, visit);
      if (attrs.style) cssReferences(attrs.style, visit);
    },
    ontext(text) {
      if (style) cssReferences(text, visit);
    },
    onclosetag(name) {
      if (name === 'style') style = false;
    },
  }).end(html);
}
