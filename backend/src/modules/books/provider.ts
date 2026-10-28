import { createHash } from 'node:crypto';
import { providerBookSchema, type BookProvider, type DiscoverInput, type ProviderBook, type ResolveInput } from './schema.js';

const USER_AGENT = 'XiaoYangWorkbench/1.0 (local desktop application)';
const directionQueries: Record<string, string[]> = {
  '沟通技巧': ['沟通技巧', '人际沟通', '有效沟通', '冲突解决', '谈判', 'communication skills', 'interpersonal communication', 'conversation', 'conflict resolution', 'negotiation'],
  '人际沟通': ['人际沟通', '沟通技巧', 'interpersonal communication', 'communication skills', 'conversation'],
  '有效沟通': ['有效沟通', '沟通技巧', 'communication skills', 'effective communication', 'conversation'],
  '冲突解决': ['冲突解决', 'conflict resolution', 'negotiation', 'interpersonal communication'],
  '谈判': ['谈判', 'negotiation', 'conflict resolution', 'communication skills'],
};

class PublicHttpClient {
  private readonly cache = new Map<string, { expiresAt: number; value: unknown }>();
  private readonly nextAllowed = new Map<string, number>();
  constructor(private readonly timeoutMs = 12000, private readonly ttlMs = 24 * 60 * 60 * 1000, private readonly minIntervalMs = 1000) {}

  async json<T>(url: string, options: { headers?: Record<string, string>; cacheKey: string }): Promise<T> {
    const cached = this.cache.get(options.cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.value as T;
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') throw new Error('BOOK_PROVIDER_URL_NOT_ALLOWED');
    const host = parsed.host;
    const wait = Math.max(0, (this.nextAllowed.get(host) ?? 0) - Date.now());
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    this.nextAllowed.set(host, Date.now() + this.minIntervalMs);
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const response = await fetch(parsed, { headers: { 'user-agent': USER_AGENT, accept: 'application/json,text/plain', ...options.headers }, signal: controller.signal });
        if (response.status === 429 || response.status >= 500 || response.status === 408) {
          const retryAfter = Number(response.headers.get('retry-after') ?? '');
          const delay = Number.isFinite(retryAfter) ? Math.min(retryAfter * 1000, 10000) : 500 * (attempt + 1);
          await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }
        if (!response.ok) throw new Error(`BOOK_PROVIDER_HTTP_${response.status}`);
        const value = await response.json() as T;
        this.cache.set(options.cacheKey, { expiresAt: Date.now() + this.ttlMs, value });
        return value;
      } catch (error) {
        lastError = error;
        if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
      } finally { clearTimeout(timer); }
    }
    throw lastError instanceof Error ? lastError : new Error('BOOK_PROVIDER_UNAVAILABLE');
  }

  async text(url: string, cacheKey: string): Promise<string> {
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.value as string;
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') throw new Error('BOOK_PROVIDER_URL_NOT_ALLOWED');
    const host = parsed.host;
    const wait = Math.max(0, (this.nextAllowed.get(host) ?? 0) - Date.now());
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    this.nextAllowed.set(host, Date.now() + this.minIntervalMs);
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(parsed, { headers: { 'user-agent': USER_AGENT, accept: 'text/plain,text/html' }, signal: controller.signal });
      if (!response.ok) throw new Error(`BOOK_PROVIDER_HTTP_${response.status}`);
      const value = await response.text();
      this.cache.set(cacheKey, { expiresAt: Date.now() + this.ttlMs, value });
      return value;
    } finally { clearTimeout(timer); }
  }
}

const client = new PublicHttpClient();
const normalize = (value: string) => value.normalize('NFKC').trim().toLocaleLowerCase();
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const isbn = (value: unknown) => typeof value === 'string' ? value.replace(/[^0-9Xx]/g, '') : null;
const language = (value: unknown) => typeof value === 'string' && value.length >= 2 ? value.slice(0, 16) : 'en';
const first = <T>(value: T[] | undefined) => value?.[0] ?? null;

function openLibraryBook(doc: any): ProviderBook {
  const workId = typeof doc.key === 'string' && doc.key.startsWith('/works/') ? doc.key.slice(7) : null;
  const editionId = typeof doc.cover_edition_key === 'string' ? doc.cover_edition_key : null;
  const title = String(doc.title ?? 'Untitled');
  const authors = Array.isArray(doc.author_name) ? doc.author_name.filter((value: unknown): value is string => typeof value === 'string') : [];
  const sourceUrl = workId ? `https://openlibrary.org/works/${workId}` : `https://openlibrary.org/search?q=${encodeURIComponent(title)}`;
  return providerBookSchema.parse({
    title, authors, language: language(first(doc.language)), external: { provider: 'openlibrary', workId, volumeId: null },
    editions: [{ provider: 'openlibrary', providerEditionId: editionId, isbn: isbn(first(doc.isbn)), language: language(first(doc.language)), publisher: first(doc.publisher), publicationYear: Number(doc.first_publish_year) || null, format: 'book', metadata: { coverId: doc.cover_i ?? null, editionCount: doc.edition_key?.length ?? 0 }, sources: [{ type: 'catalog_metadata', url: sourceUrl, provider: 'openlibrary', licenseStatus: 'unknown', accessStatus: 'available', claimedCompleteness: 'none', actualContent: 'none', chapters: [], evidence: [{ kind: 'bibliographic_metadata', locator: sourceUrl, contentHash: null, provenance: 'Open Library public catalog metadata' }], metadata: { workId, editionId } }] }],
  });
}

export class OpenLibraryBookProvider implements BookProvider {
  async discover(input: DiscoverInput): Promise<ProviderBook[]> {
    const queries = (directionQueries[input.direction] ?? [input.direction]).filter((query) => input.language !== 'en' || /[a-z]/i.test(query));
    const results: ProviderBook[] = [];
    for (const query of queries) {
      const payload = await client.json<any>(`https://openlibrary.org/search.json?q=${encodeURIComponent(query)}&limit=${Math.min(input.limit, 5)}&fields=key,title,author_name,isbn,language,publisher,first_publish_year,cover_edition_key,cover_i,edition_key`, { cacheKey: `ol:discover:${normalize(query)}:${input.language}` });
      for (const doc of payload.docs ?? []) results.push(openLibraryBook(doc));
    }
    return dedupe(results).slice(0, input.limit);
  }

  async resolve(input: ResolveInput): Promise<ProviderBook[]> {
    const query = input.isbn ? `isbn=${encodeURIComponent(input.isbn)}` : `title=${encodeURIComponent(input.title)}${input.author ? `&author=${encodeURIComponent(input.author)}` : ''}`;
    const payload = await client.json<any>(`https://openlibrary.org/search.json?${query}&limit=10&fields=key,title,author_name,isbn,language,publisher,first_publish_year,cover_edition_key,cover_i,edition_key`, { cacheKey: `ol:resolve:${normalize(JSON.stringify(input))}` });
    return dedupe((payload.docs ?? []).map(openLibraryBook)).slice(0, 10);
  }
}

export class GoogleBooksProvider implements BookProvider {
  constructor(private readonly apiKey?: string) {}
  private async query(input: string): Promise<ProviderBook[]> {
    const key = this.apiKey ? `&key=${encodeURIComponent(this.apiKey)}` : '';
    const payload = await client.json<any>(`https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(input)}&maxResults=10${key}`, { cacheKey: `gb:${normalize(input)}` });
    return (payload.items ?? []).map((item: any) => {
      const info = item.volumeInfo ?? {}; const access = item.accessInfo ?? {};
      const identifiers = info.industryIdentifiers ?? [];
      const sourceUrl = info.previewLink ?? `https://books.google.com/books?id=${item.id}`;
      return providerBookSchema.parse({ title: info.title ?? item.id, authors: info.authors ?? [], language: language(info.language), external: { provider: 'googlebooks', workId: null, volumeId: item.id }, editions: [{ provider: 'googlebooks', providerEditionId: item.id, isbn: isbn(first(identifiers.map((x: any) => x.identifier))), language: language(info.language), publisher: info.publisher ?? null, publicationYear: Number.parseInt(String(info.publishedDate ?? '').slice(0, 4), 10) || null, format: 'book', metadata: { previewLink: info.previewLink ?? null, viewability: access.viewability ?? null, epub: access.epub ?? null, pdf: access.pdf ?? null }, sources: [{ type: access.viewability === 'PARTIAL' ? 'legal_preview' : 'catalog_metadata', url: sourceUrl, provider: 'googlebooks', licenseStatus: access.viewability === 'PARTIAL' ? 'official' : 'unknown', accessStatus: 'available', claimedCompleteness: access.viewability === 'PARTIAL' ? 'partial' : 'none', actualContent: 'none', chapters: [], evidence: [{ kind: access.viewability === 'PARTIAL' ? 'preview_metadata' : 'bibliographic_metadata', locator: sourceUrl, contentHash: null, provenance: 'Google Books public volume metadata' }], metadata: { volumeId: item.id } }] }], });
    });
  }
  discover(input: DiscoverInput) { return this.query(input.direction); }
  resolve(input: ResolveInput) { return this.query(input.isbn ? `isbn:${input.isbn}` : `${input.title}${input.author ? ` ${input.author}` : ''}`); }
}

export class ProjectGutenbergProvider implements BookProvider {
  async discover(input: DiscoverInput): Promise<ProviderBook[]> { return this.resolve({ title: input.direction }); }
  async resolve(input: ResolveInput): Promise<ProviderBook[]> {
    const payload = await client.json<any>(`https://gutendex.com/books/?search=${encodeURIComponent(input.title)}&languages=en`, { cacheKey: `gutendex:${normalize(input.title)}` });
    return Promise.all((payload.results ?? []).slice(0, 5).map(async (book: any) => {
      const id = String(book.id); const textUrl = book.formats?.['text/plain; charset=utf-8'] ?? book.formats?.['text/plain'];
      let actualContent: 'full' | 'none' = 'none'; let contentHash: string | null = null; let contentBytes: number | null = null;
      let chapters: Array<{ number: number; title: string; locator: string; availability: 'full' }> = [];
      if (typeof textUrl === 'string') {
        try {
          const text = await client.text(textUrl, `gutenberg:text:${id}`);
          const headings = [...text.matchAll(/^\s*(Chapter\s+(?:[0-9IVXLCDM]+|one|two|three|four|five|six|seven|eight|nine|ten)(?:[.:][^\r\n]*)?)\s*$/gim)];
          chapters = headings.map((heading, index) => ({ number: index + 1, title: heading[1].trim(), locator: `${textUrl}#offset=${heading.index}`, availability: 'full' }));
          if (text.length > 0) { actualContent = 'full'; contentHash = hash(text); contentBytes = Buffer.byteLength(text); }
        } catch { actualContent = 'none'; }
      }
      const hasText = actualContent === 'full';
      return providerBookSchema.parse({ title: book.title, authors: (book.authors ?? []).map((author: any) => author.name), language: 'en', external: { provider: 'gutenberg', workId: id, volumeId: null }, editions: [{ provider: 'gutenberg', providerEditionId: id, isbn: null, language: 'en', publisher: 'Project Gutenberg', publicationYear: null, format: 'text', metadata: { gutenbergId: id }, sources: [{ type: hasText ? 'full_text' : 'catalog_metadata', url: textUrl ?? `https://www.gutenberg.org/ebooks/${id}`, provider: 'gutenberg', licenseStatus: hasText ? 'public_domain' : 'unknown', accessStatus: hasText ? 'available' : 'unavailable', claimedCompleteness: hasText ? 'full' : 'none', actualContent: hasText ? 'full' : 'none', chapters, evidence: [{ kind: hasText ? 'full_text' : 'bibliographic_metadata', locator: textUrl ?? null, contentHash: contentHash, provenance: hasText ? `Project Gutenberg verified text (${contentBytes} bytes)` : 'Project Gutenberg catalog' }, ...chapters.map((chapter) => ({ kind: 'chapter_heading', locator: chapter.locator, contentHash, provenance: `Project Gutenberg text heading: ${chapter.title}` }))], metadata: { gutenbergId: id, contentHash, contentBytes } }] }], });
    }));
  }
}

export class WikisourceProvider implements BookProvider {
  constructor(private readonly language = 'en') {}
  async discover(input: DiscoverInput): Promise<ProviderBook[]> { return this.resolve({ title: input.direction }); }
  async resolve(input: ResolveInput): Promise<ProviderBook[]> {
    const host = this.language === 'zh' ? 'zh.wikisource.org' : 'en.wikisource.org';
    const payload = await client.json<any>(`https://${host}/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(input.title)}&format=json&utf8=1&srlimit=5`, { cacheKey: `wikisource:${host}:${normalize(input.title)}` });
    return Promise.all((payload.query?.search ?? []).slice(0, 5).map(async (item: any) => {
      const title = String(item.title ?? input.title); const pageUrl = `https://${host}/wiki/${encodeURIComponent(title.replaceAll(' ', '_'))}`;
      let text = ''; try { const page = await client.json<any>(`https://${host}/w/api.php?action=query&prop=extracts&explaintext=1&titles=${encodeURIComponent(title)}&format=json&formatversion=2`, { cacheKey: `wikisource:page:${host}:${normalize(title)}` }); text = String(page.query?.pages?.[0]?.extract ?? ''); } catch { text = ''; }
      const actualContent = text.length > 0 ? 'partial' : 'none';
      return providerBookSchema.parse({ title, authors: [], language: this.language === 'zh' ? 'zh-CN' : 'en', external: { provider: 'wikisource', workId: title, volumeId: null }, editions: [{ provider: 'wikisource', providerEditionId: title, isbn: null, language: this.language === 'zh' ? 'zh-CN' : 'en', publisher: 'Wikisource', publicationYear: null, format: 'html', metadata: { pageId: item.pageid ?? null }, sources: [{ type: actualContent === 'partial' ? 'excerpt' : 'catalog_metadata', url: pageUrl, provider: 'wikisource', licenseStatus: actualContent === 'partial' ? 'public_domain_or_open' : 'unknown', accessStatus: actualContent === 'partial' ? 'available' : 'unavailable', claimedCompleteness: actualContent === 'partial' ? 'partial' : 'none', actualContent, chapters: [], evidence: [{ kind: actualContent === 'partial' ? 'page_text' : 'bibliographic_metadata', locator: pageUrl, contentHash: actualContent === 'partial' ? hash(text) : null, provenance: 'Wikisource public MediaWiki page' }], metadata: { pageId: item.pageid ?? null, contentBytes: actualContent === 'partial' ? Buffer.byteLength(text) : 0 } }] }], });
    }));
  }
}

export class StandardEbooksProvider implements BookProvider {
  async discover(input: DiscoverInput): Promise<ProviderBook[]> { return this.resolve({ title: input.direction }); }
  async resolve(input: ResolveInput): Promise<ProviderBook[]> {
    const payload = await client.json<any>(`https://standardebooks.org/ebooks/search.json?q=${encodeURIComponent(input.title)}`, { cacheKey: `standardebooks:${normalize(input.title)}` });
    const items = Array.isArray(payload) ? payload : payload.results ?? payload;
    return Promise.all((Array.isArray(items) ? items : []).slice(0, 5).map(async (item: any) => {
      const title = String(item.title ?? item.name ?? input.title);
      const slug = String(item.slug ?? title.toLocaleLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''));
      const url = `https://standardebooks.org/ebooks/${slug}`;
      const textUrl = item.formats?.['text/plain'] ?? item.formats?.txt ?? item.textUrl;
      let actualContent: 'full' | 'none' = 'none'; let contentHash: string | null = null; let contentBytes: number | null = null;
      if (typeof textUrl === 'string' && /^https:\/\//.test(textUrl)) {
        try { const text = await client.text(textUrl, `standardebooks:text:${slug}`); if (text.trim()) { actualContent = 'full'; contentHash = hash(text); contentBytes = Buffer.byteLength(text); } } catch { actualContent = 'none'; }
      }
      const full = actualContent === 'full';
      return providerBookSchema.parse({ title, authors: Array.isArray(item.authors) ? item.authors.map((author: any) => typeof author === 'string' ? author : author.name).filter(Boolean) : [], language: item.language === 'zh' ? 'zh-CN' : 'en', external: { provider: 'standardebooks', workId: slug, volumeId: null }, editions: [{ provider: 'standardebooks', providerEditionId: slug, isbn: null, language: item.language === 'zh' ? 'zh-CN' : 'en', publisher: 'Standard Ebooks', publicationYear: null, format: full ? 'text' : 'epub', metadata: { slug, contentHash, contentBytes }, sources: [{ type: full ? 'full_text' : 'catalog_metadata', url: textUrl ?? url, provider: 'standardebooks', licenseStatus: 'public_domain', accessStatus: full ? 'available' : 'unavailable', claimedCompleteness: full ? 'full' : 'none', actualContent, chapters: full ? [{ number: 1, title: 'Full text', locator: textUrl, availability: 'full' }] : [], evidence: [{ kind: full ? 'full_text' : 'bibliographic_metadata', locator: textUrl ?? url, contentHash, provenance: full ? `Standard Ebooks verified text (${contentBytes} bytes)` : 'Standard Ebooks public catalog' }], metadata: { slug, contentHash, contentBytes } }] }], });
    }));
  }
}

export class ChinaBookSourceAggregator implements BookProvider {
  constructor(private readonly providers: BookProvider[]) {}
  private async run(method: 'discover' | 'resolve', input: DiscoverInput | ResolveInput) {
    const results = await Promise.all(this.providers.map(async (provider) => {
      try { return await provider[method](input as never); } catch { return []; }
    }));
    return dedupe(results.flat()).sort((a, b) => sourceRank(b) - sourceRank(a));
  }
  discover(input: DiscoverInput) { return this.run('discover', input).then((books) => books.slice(0, input.limit)); }
  resolve(input: ResolveInput) { return this.run('resolve', input); }
}

const domesticHosts = [
  'jiumodiary.com', 'yidanshu.com', 'ss.yesky.online', 'taolinks.cc', 'sobooks.cc',
  'kgbook.com', 'banshujiang.cn', 'shuge.org', 'wysk.top', 'nlc.cn', 'z-lib.li', 'booklib.org',
] as const;

export class DomesticPublicPageAdapter implements BookProvider {
  constructor(private readonly providerName: string, private readonly host: string) {}

  private async page(input: DiscoverInput | ResolveInput) {
    const url = `https://${this.host}/`;
    const html = await client.text(url, `domestic:page:${this.host}`);
    const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.replace(/<[^>]+>/g, '').trim();
    if (!title) return [];
    const cleanTitle = title.replace(/&(?:#x?[0-9a-f]+|[a-z]+);/gi, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
    return [providerBookSchema.parse({
      title: input instanceof Object && 'title' in input ? input.title : cleanTitle,
      authors: [], language: 'zh-CN', external: { provider: this.providerName, workId: null, volumeId: null },
      editions: [{ provider: this.providerName, providerEditionId: null, isbn: null, language: 'zh-CN', publisher: null, publicationYear: null, format: null,
        metadata: { homepageTitle: cleanTitle, capabilityStatus: 'homepage_only' },
        sources: [{ type: 'catalog_metadata', url, provider: this.providerName, licenseStatus: 'unknown', accessStatus: 'available', claimedCompleteness: 'none', actualContent: 'none', chapters: [], evidence: [{ kind: 'bibliographic_metadata', locator: url, contentHash: null, provenance: `公开首页标题：${cleanTitle}` }], metadata: { homepageOnly: true } }],
      }],
    })];
  }
  discover(input: DiscoverInput) { return this.page(input); }
  resolve(input: ResolveInput) { return this.page(input); }
}

export function createDomesticBookProviders(): BookProvider[] {
  return domesticHosts.map((host) => new DomesticPublicPageAdapter(host === 'z-lib.li' ? 'z-library-public' : host === 'booklib.org' ? 'booklib-public' : host, host));
}

function sourceRank(book: ProviderBook) { return Math.max(...book.editions.flatMap((edition) => edition.sources.map((source) => source.actualContent === 'full' ? 3 : source.actualContent === 'partial' ? 2 : 1)), 0); }

export class CompositeBookProvider implements BookProvider {
  constructor(private readonly providers: BookProvider[]) {}
  private async run(method: 'discover' | 'resolve', input: DiscoverInput | ResolveInput) {
    const results = await Promise.all(this.providers.map(async (provider) => { try { return await provider[method](input as never); } catch { return []; } }));
    return dedupe(results.flat());
  }
  discover(input: DiscoverInput) { return this.run('discover', input).then((books) => books.slice(0, input.limit)); }
  resolve(input: ResolveInput) { return this.run('resolve', input); }
}

function dedupe(books: ProviderBook[]) {
  const groups: Array<{ book: ProviderBook; keys: Set<string> }> = [];
  for (const book of books) {
    const edition = book.editions[0];
    const keys = new Set([
      book.external?.workId ? `${book.external.provider}:work:${book.external.workId}` : '',
      book.external?.volumeId ? `${book.external.provider}:volume:${book.external.volumeId}` : '',
      edition?.isbn ? `isbn:${edition.isbn}` : '',
      `title:${normalize(book.title)}:${normalize(book.authors[0] ?? '')}:${edition?.language ?? book.language}`,
    ].filter(Boolean));
    const match = groups.find((group) => [...keys].some((key) => group.keys.has(key)));
    if (!match) groups.push({ book, keys });
    else {
      match.keys = new Set([...match.keys, ...keys]);
      for (const incomingEdition of book.editions) {
        const existingEdition = match.book.editions.find((candidate) => candidate.provider === incomingEdition.provider && candidate.providerEditionId === incomingEdition.providerEditionId)
          ?? match.book.editions.find((candidate) => candidate.isbn && candidate.isbn === incomingEdition.isbn && candidate.language === incomingEdition.language);
        if (!existingEdition) match.book.editions.push(incomingEdition);
        else existingEdition.sources.push(...incomingEdition.sources.filter((source) => !existingEdition.sources.some((candidate) => candidate.url === source.url)));
      }
    }
  }
  return groups.map(({ book }) => book);
}

export function createDefaultBookProvider(): BookProvider {
  if (process.env.ENABLE_PROJECT_GUTENBERG === 'true') {
    return new CompositeBookProvider([new OpenLibraryBookProvider(), new ProjectGutenbergProvider()]);
  }
  return new ChinaBookSourceAggregator(createDomesticBookProviders());
}

export class UnavailableBookProvider implements BookProvider {
  async discover(): Promise<ProviderBook[]> { throw new Error('BOOK_PROVIDER_NOT_CONFIGURED'); }
  async resolve(): Promise<ProviderBook[]> { throw new Error('BOOK_PROVIDER_NOT_CONFIGURED'); }
}

export class HttpBookProvider implements BookProvider {
  constructor(private readonly endpoint: string, private readonly apiKey: string, private readonly timeoutMs = 8000) {}
  private async request(path: string, body: unknown): Promise<ProviderBook[]> {
    if (!this.endpoint || !this.apiKey) throw new Error('BOOK_PROVIDER_NOT_CONFIGURED');
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try { const response = await fetch(new URL(path, this.endpoint), { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}`, 'user-agent': USER_AGENT }, body: JSON.stringify(body), signal: controller.signal }); if (!response.ok) throw new Error(`BOOK_PROVIDER_HTTP_${response.status}`); const payload: unknown = await response.json(); const books = Array.isArray(payload) ? payload : (payload as { books?: unknown }).books; if (!Array.isArray(books)) throw new Error('BOOK_PROVIDER_INVALID_RESPONSE'); return books.map((book) => providerBookSchema.parse(book)); } finally { clearTimeout(timer); }
  }
  discover(input: DiscoverInput) { return this.request('/discover', input); }
  resolve(input: ResolveInput) { return this.request('/resolve', input); }
}
