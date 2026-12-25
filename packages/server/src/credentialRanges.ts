import { looksLikeWords, privateKeyRanges, type TextRange } from "./privateKeyRanges.js";

interface TokenRule {
  /** What it captures first and second (a name or header before the secret, an `@` after it) stays visible. */
  readonly pattern: RegExp;
  readonly accept?: (secret: string) => boolean;
}

const LOCAL_HOST = String.raw`localhost|\d{1,3}(?:\.\d{1,3}){3}`;
const DOTTED_NAME = String.raw`[\w-]+(?:\.[\w-]+)+`;

/**
 * `name:1234…@` can be a host and port or a user and password. It counts as a host and port when a closing quote, a
 * `?key=` query or a `/@` path follows the number, or when a known `host` comes before it. Anything less clear is hidden.
 */
function notHostAndPort(host: string): string {
  const closingQuote = String.raw`\\*['"\x60][,;:)\]}>]|\\+n`;
  const query = String.raw`\?[\w.-]+=`;
  return String.raw`(?!(?:${host}):\d{1,5}[#,&|)\]}<>]|(?:${LOCAL_HOST}|${DOTTED_NAME}):\d{1,5}(?:\/|${query})|[^\s/:@]+:\d{2,5}(?:${closingQuote}|(?:\/[^\s?@:]*)?${query}|\/(?:[^\s?@:]*\/)?@))`;
}

// A pattern must not rescan the same characters from many starting points: it either takes all it has read, or
// can start only once in each run of the characters it repeats. That keeps every rule linear.
const TOKEN_RULES: ReadonlyArray<TokenRule> = [
  { pattern: /(?<![A-Za-z0-9])sk-[\w-]{20,}/g },
  { pattern: /AIza[\w-]{30,}/g },
  { pattern: /gh[pousr]_[A-Za-z0-9]{25,}/g },
  { pattern: /github_pat_\w{30,}/g },
  { pattern: /xox[baprs]-[A-Za-z0-9-]{20,}/g },
  { pattern: /xapp-\d-[A-Z0-9]+-\d+-[A-Za-z0-9]{20,}/g },
  { pattern: /(?<![A-Za-z0-9])A(?:KIA|SIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g },
  { pattern: /(secret_?access_?key[\\"']*\s*[=:]\s*[\\"']*)(?=[A-Za-z0-9/+=]{40})[A-Za-z0-9/+]{38,}={0,2}/gi },
  // Google: access tokens (`ya29.a0…`, `ya29.c.…`), refresh tokens, client secrets.
  { pattern: /(?<![A-Za-z0-9])ya29\.(?=[\w.-]{20})[\w-]+(?:\.[\w-]+)*/g },
  { pattern: /(?<![\w/])1\/\/0[\w-]{40,}|GOCSPX-[\w-]{20,}/g },
  // GitLab: every token prefix, with the `.xx.xxxxxxx` tail of routable tokens.
  { pattern: /(?<![A-Za-z0-9])gl(?:pat|oas|dt|rtr?|ft|soat|cbt|ptt|agent|imt|ffct|wt)-[\w-]{20,}(?:\.[\w-]{2}\.[\w-]{7,})?/g },
  // A name such as `sk_test_integrationTests_enabled` is not a key.
  { pattern: /(?<![A-Za-z0-9])[sr]k_(?:live|test)_(?:(?=[A-Za-z]*\d)[A-Za-z0-9]{16,}|[A-Za-z0-9]{16,}(?!\w))/g },
  { pattern: /(?<![A-Za-z0-9])(?:npm_[A-Za-z0-9]{36}|(?:hf_|lin_api_)[A-Za-z0-9]{30,})(?!\w)/g },
  { pattern: /(?<![A-Za-z0-9])SG\.[\w-]{16,}\.[\w-]{32,}|SG\.[\w-]{22}\.[\w-]{43}/g },
  // JWT: the pattern takes every dotted part, then `accept` checks that a payload and a signature are among them.
  { pattern: /(?<![A-Za-z0-9])eyJ[\w-]{10,}(?:\.[\w-]+)*/g, accept: (token) => /\.eyJ[\w-]{10,}\.[\w-]{10}/.test(token) },
  { pattern: /(Authorization[\\"']*[ \t]*[:=][ \t]*[\\"']*Basic[ \t]+)[\w+/-]+={0,2}/gi, accept: isBasicCredentials },
  { pattern: /\b(Bearer\s+)[\w.~+/=-]{23,}[\w~+/=-]/gi },
  // Passwords in database URLs often hold raw `#`, `/`, `?`, `:` or quotes.
  {
    pattern: new RegExp(
      String.raw`((?:postgres|postgresql|mysql|mongodb|redis)(?:\+srv)?:\/\/${notHostAndPort(LOCAL_HOST)}[^:\s/?#'\x22\x60]*:)(?:(?:[^\s/?"\x60]|\?(?![\w.-]+=))+|[^@\s:"'\x60]+|[^@\s/]+)(@)`,
      "gi"
    ),
  },
  // Any other `scheme://user:password@host`. An image tag before `@sha256:` is not a password, nor is the path in
  // `git@github.com:org/repo@v1`.
  {
    pattern: new RegExp(
      String.raw`(:\/\/${notHostAndPort(`${LOCAL_HOST}|${DOTTED_NAME}`)}[^\s/?#"\x60:]*:)(?:[^\s/?#"\x60]+|(?<!\.[A-Za-z]{2,}:)[^\s"\x60@:]+)(@)(?!sha\d+:)`,
      "g"
    ),
  },
];

// eslint-disable-next-line no-control-regex
const USER_PASSWORD_RE = /^(?:[^\x00-\x1F\x7F-\x9F:]+:[^\x00-\x1F\x7F-\x9F]*|:[^\x00-\x1F\x7F-\x9F]+)$/;
const utf8 = new TextDecoder("utf-8", { fatal: true });

/** Tells `user:password` in base64 from the prose that can follow the words "Authorization: Basic". */
function isBasicCredentials(token: string): boolean {
  if (token.endsWith("=") && token.length % 4 === 0) return true;
  if (token.length >= 16 && /^[A-Za-z0-9+/]+=*$/.test(token) && !looksLikeWords(token)) return true;
  if (token.length < 8 && /^[A-Z][a-z]+$/.test(token)) return false; // "Only" decodes to ":yr"
  const bytes = Buffer.from(token, "base64");
  try {
    return USER_PASSWORD_RE.test(utf8.decode(bytes));
  } catch {
    // Not UTF-8: an older client may have sent Latin-1.
    return /^[A-Za-z0-9+/]+$/.test(token) && !looksLikeWords(token) && USER_PASSWORD_RE.test(bytes.toString("latin1"));
  }
}

/** Where the secrets in `text` are, in order and without overlaps. */
export function credentialRanges(text: string): TextRange[] {
  const found = privateKeyRanges(text);
  for (const { pattern, accept } of TOKEN_RULES) {
    for (const m of text.matchAll(pattern)) {
      const start = m.index + (m[1]?.length ?? 0);
      const end = m.index + m[0].length - (m[2]?.length ?? 0);
      if (!accept || accept(text.slice(start, end))) found.push([start, end]);
    }
  }
  found.sort((a, b) => a[0] - b[0]);
  const ranges: TextRange[] = [];
  for (const range of found) {
    const last = ranges[ranges.length - 1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else ranges.push(range);
  }
  return ranges;
}
