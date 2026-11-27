import {
  PlaylistRequestHandler,
  type Playlist,
  type PlaylistPreviousNextVideos,
  type Video,
} from 'yt-cast-receiver';

/**
 * Lightweight PlaylistRequestHandler that avoids yt-cast-receiver's default
 * youtubei.js (Innertube) scraping, which is slow and prone to signature decipher errors.
 * Firefox itself already handles watch history and autoplay UI natively.
 */
export class SimplePlaylistRequestHandler extends PlaylistRequestHandler {
  async getPreviousNextVideos(
    target: Video,
    playlist: Playlist
  ): Promise<PlaylistPreviousNextVideos> {
    const ids = playlist.videoIds;
    const idx = ids.indexOf(target.id);
    if (idx === -1) {
      return { previous: null, next: null };
    }
    const previousId = idx > 0 ? ids[idx - 1] : null;
    const nextId = idx < ids.length - 1 ? ids[idx + 1] : null;

    return {
      previous: previousId ? { id: previousId, client: target.client } : null,
      next: nextId ? { id: nextId, client: target.client } : null,
    };
  }
}
