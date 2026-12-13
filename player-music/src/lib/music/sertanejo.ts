import type { Playlist, Track } from "./types";

function normalize(value?: string | null): string {
  return (value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

const SERTANEJO_TERMS = ["sertanejo", "sertaneja", "moda de viola", "modao", "viola caipira"];

/**
 * Área Sertanejo sem catálogo protegido: só entra música que o próprio
 * usuário importou/organizou ou faixa autorizada já existente, identificada
 * por gênero, pasta, caminho, álbum ou playlist chamada Sertanejo.
 * Não classifica por artista famoso nem inclui música comercial sem licença.
 */
export function isSertanejoTrack(track: Track, playlists: Playlist[] = []): boolean {
  if (
    playlists.some(
      (playlist) =>
        normalize(playlist.name).includes("sertanejo") && playlist.trackIds.includes(track.id),
    )
  ) {
    return true;
  }
  const haystack = [track.genre, track.folderName, track.path, track.album, track.title]
    .map(normalize)
    .join(" ");
  return SERTANEJO_TERMS.some((term) => haystack.includes(term));
}

export function sertanejoTracks(tracks: Track[], playlists: Playlist[] = []): Track[] {
  return tracks.filter((track) => isSertanejoTrack(track, playlists));
}
