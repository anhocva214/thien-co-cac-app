/**
 * Which links a note may hold. Mirrors `external_link` in src-tauri/src/links.rs, which checks
 * again before anything is opened: http(s) with a host, or a plain mailto.
 */

const MAX_LINK_LEN = 2048;
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const EMAIL = /^[^\s@/:]+@[^\s@/:]+\.[^\s@/:]+$/;
/** Windows hands a mailto: link to the mail app's command line: nothing that could split it. */
const MAIL_UNSAFE = /[\s"'\\<>`^|{}\p{Cc}]/u;
const MAIL_FIELDS = new Set(["to", "cc", "bcc", "subject", "body"]);

/** "example.com/x" → "https://example.com/x", "ai@x.vn" → "mailto:ai@x.vn"; unsafe → null. */
export function normalizeLink(input: string): string | null {
  const text = input.trim();
  // Bytes, as Rust counts; "/x", "//host" or "\\host" would be read as a path, not a site.
  if (!text || new TextEncoder().encode(text).length > MAX_LINK_LEN || /^[/\\]/.test(text)) return null;
  const href = HAS_SCHEME.test(text) ? text : EMAIL.test(text) ? `mailto:${text}` : `https://${text}`;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.protocol === "https:" || url.protocol === "http:") return href; // URL requires a host
  if (
    url.protocol === "mailto:" &&
    !MAIL_UNSAFE.test(href) &&
    [...url.searchParams.keys()].every((k) => MAIL_FIELDS.has(k.toLowerCase()))
  ) {
    return href;
  }
  return null;
}

/**
 * Whether text typed or pasted should become a link by itself: an allowed link that either
 * names its scheme or has a dotted host that is not a bare IP address.
 */
export function autoLinkable(text: string): boolean {
  const href = normalizeLink(text);
  if (href === null) return false;
  if (HAS_SCHEME.test(text.trim())) return true;
  const host = href.startsWith("mailto:") ? href.slice(href.lastIndexOf("@") + 1) : new URL(href).hostname;
  return host.includes(".") && !/^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}
