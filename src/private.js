// Keeps secrets out of the log, the job summary and the comment. GitHub masks registered
// secrets in the first two, but nothing masks a comment sent through its API.

const mixed = (text) => /\d/.test(text) && /[a-z]/i.test(text);
// A path part that looks like a key, as in https://mcp.example.com/s/3f9c1b7e2a64d8/mcp
const looksLikeKey = (part) =>
  part.length >= 12 && mixed(part) && (/[a-z0-9]{12}/i.test(part) || (part.length >= 16 && /[a-z]/.test(part) && /[A-Z]/.test(part)) || part.split(/[-_.~]/).filter(mixed).length >= 3);

const decode = (text) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

// The parts of an address that should not be shared: sign-in details, the query and anything like a key.
export function privateParts(address, { hash = true } = {}) {
  if (!URL.canParse(address)) return [];
  const url = new URL(address);
  const query = url.search.slice(1);
  const values = query.split("&").map((pair) => pair.slice(pair.indexOf("=") + 1)).filter((v) => v.length >= 6);
  const parts = [url.username, url.password, query, hash ? url.hash.slice(1) : "", ...values, ...url.pathname.split("/").filter((p) => looksLikeKey(decode(p)))].filter(Boolean);
  return [...new Set(parts.flatMap((p) => [p, decode(p)]))];
}

const fold = (text) => text.replace(/[A-Z]/g, (c) => c.toLowerCase());

// The certifier shortens long text, and a server can encode it another way. So the start of a
// secret is enough to hide it, up to the next space or quote.
function hideKnown(text, secrets) {
  const known = [...new Set(secrets.filter((s) => s?.length >= 3).flatMap((s) => [s, encodeURIComponent(s)]).map(fold))].map((s) => {
    // Every address starts with https://, so that much alone is no match.
    const scheme = /^https?(?::\/\/|%3a%2f%2f)/.exec(s)?.[0].length ?? 0;
    return { s, start: s.slice(0, scheme + 8) };
  });
  if (!known.length) return text;
  const folded = fold(text);
  let out = "";
  for (let at = 0; at < text.length; ) {
    let length = 0;
    let whole = false;
    for (const { s, start } of known) {
      if (!folded.startsWith(start, at)) continue;
      let n = start.length;
      while (n < s.length && folded[at + n] === s[n]) n++;
      if (n > length) [length, whole] = [n, n === s.length];
    }
    if (!length) out += text[at++];
    else {
      at += length;
      if (!whole) at += /^[^\s"'<>]*/.exec(text.slice(at))[0].length;
      out += "***";
    }
  }
  return out;
}

// Also hides the private parts of any address in the text, such as where a redirect leads.
export const hider = (secrets) => (text) =>
  hideKnown(String(text), secrets).replace(/https?:\/\/[^\s"'<>]+/gi, (address) => hideKnown(address, privateParts(address, { hash: false })));
