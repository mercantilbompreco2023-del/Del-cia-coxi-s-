import type { Track } from "./types";

export type OfflineOrigin = "imported" | "cloud" | "official" | "demo";

/**
 * Só baixa para offline o que já está autorizado no aplicativo:
 * - cloud: arquivo privado da própria conta do usuário;
 * - official: catálogo publicado pelo administrador após confirmar direitos;
 * - demo: faixas CC0 incluídas no projeto.
 * Não existe busca/download de música protegida de terceiros.
 */
export function canDownloadOffline(track: Pick<Track, "source">): boolean {
  return track.source === "cloud" || track.source === "official" || track.source === "demo";
}

export function offlineRightsMessage(track: Pick<Track, "source" | "title">): string {
  if (track.source === "official") {
    return `Baixar “${track.title}” para ouvir sem internet? Ela foi publicada no catálogo oficial como música própria ou licenciada.`;
  }
  if (track.source === "demo") {
    return `Baixar “${track.title}” para ouvir sem internet? É uma faixa de demonstração livre (CC0) do aplicativo.`;
  }
  return `Baixar “${track.title}” para ouvir sem internet? Confirme que a música é sua ou que você tem licença/autorização para guardar uma cópia neste aparelho.`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / Math.pow(1024, index)).toFixed(index >= 2 ? 2 : 0)} ${units[index]}`;
}

export function summarizeOffline(
  files: Array<{ blob?: Blob | null; origin?: OfflineOrigin | undefined }>,
) {
  const byOrigin: Record<OfflineOrigin, { count: number; bytes: number }> = {
    imported: { count: 0, bytes: 0 },
    cloud: { count: 0, bytes: 0 },
    official: { count: 0, bytes: 0 },
    demo: { count: 0, bytes: 0 },
  };
  let totalBytes = 0;
  for (const file of files) {
    const bytes = file.blob?.size ?? 0;
    totalBytes += bytes;
    const origin = file.origin ?? "imported";
    byOrigin[origin].count += 1;
    byOrigin[origin].bytes += bytes;
  }
  return { count: files.length, totalBytes, byOrigin };
}
