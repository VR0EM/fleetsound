/** Song names as people mean them, out of YouTube titles. */

// Words in brackets that say something about the upload, not the song.
const NOISE = /official|video|audio|lyrics?|visuali[sz]er|remaster(ed)?|hd|hq|4k|mv|clip|explicit/i;

/** "Elton John - I'm Still Standing (Lyrics)" by "Taj Tracks" → Elton John, I'm Still Standing. */
export function cleanTrack({ title = '', artist = '' }) {
  let name = title.replace(/[([][^)\]]*[)\]]/g, (part) => (NOISE.test(part) ? '' : part)).replace(/\s+/g, ' ').trim();
  let by = artist.replace(/\s*-\s*Topic$/, '').replace(/VEVO$/i, '').replace(/\s+Official$/i, '').trim();
  const dash = name.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (dash) [, by, name] = dash;
  name = name.replace(/\s+(ft\.?|feat\.?)\s.*$/i, '').trim();
  return { title: name, artist: by };
}

/** Lowercase letters and digits only: "Golden Brown (Lyrics)!" → "golden brown lyrics". */
export const plain = (text = '') => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** A song by its name: the same one whatever link it came from. */
export const songName = (t) => `${t.artist}|${t.title}`.toLowerCase();
