// Match the header, not the payload: it can be empty, percent-encoded, or
// wrapped across lines. A bare `data:` followed by source text and a comma is
// not enough. The media type is optional, but if present needs type/subtype.
const token = "[A-Za-z0-9!#$%&'*+.^_`|~-]+";
const quotedValue = String.raw`"(?:[^"\\\r\n]|\\[^\r\n])*"`;
// Accept token-only flags as well as name=value parameters: ;base64 is
// standard, but senders also use e.g. ;utf8 for inline SVGs.
const parameter = String.raw`;[ \t]*${token}(?:[ \t]*=[ \t]*(?:${token}|${quotedValue}))?[ \t]*`;
const header = new RegExp(String.raw`\bdata:(?:${token}/${token}[ \t]*)?(?:${parameter})*,`, 'i');

export function containsRecoveryDataUrl(text: string): boolean {
  if (header.test(text)) return true;
  // A tool receipt can itself be JSON text. Check its escaped quotes and
  // slashes without interpreting code, decoding the payload, or changing it.
  return text.includes('\\') && /\bdata:/i.test(text) && header.test(text.replace(/\\(["\\/])/g, '$1'));
}
