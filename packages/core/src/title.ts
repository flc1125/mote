import MarkdownIt, { type Token } from 'markdown-it';
import { documentSyntax } from './document-syntax.js';
import { cjkEmphasis } from './cjk-emphasis.js';
import { stripFrontMatter } from './front-matter.js';

/** Plain text of a heading's inline token, used for slugs and the TOC. */
function inlineTextContent(token: Token): string {
  if (token.type === 'text' || token.type === 'code_inline' || token.type === 'mote_math_inline')
    return token.content;
  return (token.children ?? []).map((child) => inlineTextContent(child)).join('');
}

export function* headingTokens(tokens: readonly Token[]) {
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const inline = tokens[i + 1];
    if (token?.type === 'heading_open' && inline?.type === 'inline') {
      yield { token, inline, level: Number(token.tag.slice(1)), text: inlineTextContent(inline) };
    }
  }
}

export function documentTitle(
  headings: Iterable<{ level: number; text: string }>,
  filename: string,
): string {
  for (const heading of headings) {
    if (heading.level === 1) return heading.text;
  }
  return filename;
}

/** Share title rules with the Viewer without rendering HTML or highlighting code. */
export function extractDocumentTitle(markdown: string, filename: string): string {
  const md = new MarkdownIt({ html: true, linkify: true }).use(documentSyntax).use(cjkEmphasis);
  return documentTitle(headingTokens(md.parse(stripFrontMatter(markdown), {})), filename);
}
