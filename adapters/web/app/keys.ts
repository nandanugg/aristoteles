// A fresh draft key for the page's own maps. The browser's random UUID generator exists only
// in a secure context (https or loopback), and the owner may open the page over plain http on
// a VPS address; `crypto.getRandomValues` is available in insecure contexts too. Keys keep the
// checked shape `<prefix>:<letters, digits, dot, underscore or dash>`.
export const randomKey = (prefix: string): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return `${prefix}:${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`
}
