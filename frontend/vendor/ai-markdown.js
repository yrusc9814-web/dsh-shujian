import { marked, Renderer } from './marked.esm.js';
import DOMPurify from './purify.es.mjs';

const allowedTags = [
  'p', 'br', 'strong', 'em', 'del', 'ul', 'ol', 'li',
  'code', 'pre', 'blockquote', 'a', 'h1', 'h2', 'h3', 'h4', 'hr'
];
const allowedAttributes = ['href', 'title', 'target', 'rel'];

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, function (character) {
    return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character];
  });
}

function isSafeHttpUrl(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!/^https?:\/\//i.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch (error) {
    return false;
  }
}

const renderer = new Renderer();
// AI output is text-only: raw HTML and remote images are never passed through.
renderer.html = function () { return ''; };
renderer.image = function () { return ''; };
renderer.link = function ({ href, title, tokens }) {
  const text = this.parser.parseInline(tokens);
  if (!isSafeHttpUrl(href)) return text;
  const safeHref = escapeHtml(new URL(String(href).trim()).href);
  const safeTitle = title ? ' title="' + escapeHtml(title) + '"' : '';
  return '<a href="' + safeHref + '"' + safeTitle + ' target="_blank" rel="noopener noreferrer">' + text + '</a>';
};

export function renderMarkdown(source) {
  const html = marked.parse(String(source == null ? '' : source), {
    renderer,
    gfm: true,
    breaks: true,
    async: false
  });
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS: allowedTags,
    ALLOWED_ATTR: allowedAttributes,
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    ALLOWED_URI_REGEXP: /^https?:\/\//i,
    // target/rel 不是 URI 属性，默认会被 ALLOWED_URI_REGEXP 误伤；显式放行为 URI-safe
    ADD_URI_SAFE_ATTR: ['target', 'rel'],
    FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'svg', 'math'],
    FORBID_ATTR: ['style']
  });
}
