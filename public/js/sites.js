// Video sites whose own embedded player we drive directly (play, pause, seek, time), so
// their links skip the stream scan and the host relay. Shared by the server (sniffer)
// and the browser, so both recognise the same links.
//
// Dailymotion isn't here: its current player can only be scripted with a player ID from
// a Dailymotion account, so its links still go through the normal stream scan.

const SITES = [
  {
    site: 'youtube',
    name: 'YouTube',
    re: /(?:youtube(?:-nocookie)?\.com\/(?:watch\?(?:[^#]*&)?v=|embed\/|shorts\/|live\/|v\/|e\/)|youtu\.be\/)([\w-]{11})/i,
  },
  {
    site: 'vimeo',
    name: 'Vimeo',
    re: /(?:player\.vimeo\.com\/video\/|(?:^|[/.])vimeo\.com\/(?:(?:channels\/[\w-]+|groups\/[\w-]+\/videos|showcase\/\d+\/video|album\/\d+\/video|video)\/)?)(\d{5,12})(?:\/([\da-f]{6,20}))?(?=$|[/?#&])/i,
  },
];

// {site, id, hash?} for a link to one of the sites above, else null.
export function embedFromUrl(url) {
  const s = String(url || '');
  for (const { site, re } of SITES) {
    const m = s.match(re);
    if (!m) continue;
    const out = { site, id: m[1] };
    if (site === 'vimeo') {
      // Unlisted Vimeo videos carry a privacy hash: vimeo.com/123/abc or ?h=abc
      const hash = m[2] || s.match(/[?&]h=([\da-f]{6,20})/i)?.[1];
      if (hash) out.hash = hash;
    }
    return out;
  }
  return null;
}

export const isEmbedKind = (kind) => SITES.some((s) => s.site === kind);
export const siteName = (kind) => SITES.find((s) => s.site === kind)?.name || kind;

// The site's normal page for a video (also what its oEmbed endpoint expects).
export function pageUrl({ site, id, hash }) {
  if (site === 'youtube') return `https://www.youtube.com/watch?v=${id}`;
  if (site === 'vimeo') return `https://vimeo.com/${id}${hash ? `/${hash}` : ''}`;
  return '';
}

export function oembedUrl(e) {
  const page = encodeURIComponent(pageUrl(e));
  if (e.site === 'youtube') return `https://www.youtube.com/oembed?format=json&url=${page}`;
  if (e.site === 'vimeo') return `https://vimeo.com/api/oembed.json?url=${page}`;
  return '';
}
