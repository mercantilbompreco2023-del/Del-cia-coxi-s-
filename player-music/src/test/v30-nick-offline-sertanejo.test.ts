import { describe, expect, it } from "vitest";
import { nickFromAuthEmail, nickToAuthEmail, normalizeNick, validateNick } from "@/lib/nick-auth";
import { canDownloadOffline, formatBytes, summarizeOffline } from "@/lib/music/offline";
import { isSertanejoTrack, sertanejoTracks } from "@/lib/music/sertanejo";
import { SERTANEJO_TRACKS } from "@/lib/music/catalog";
import type { Track } from "@/lib/music/types";

const track = (over: Partial<Track>): Track => ({
  id: "x",
  title: "Teste",
  artist: "Eu",
  url: "blob:x",
  source: "local",
  ...over,
});

describe("login por nick", () => {
  it("normaliza e mapeia nick único sem diferenciar maiúsculas", () => {
    expect(normalizeNick(" @Adevaldo36 ")).toBe("adevaldo36");
    expect(nickToAuthEmail("@Adevaldo36")).toBe("adevaldo36@nick.playermusic.local");
    expect(nickFromAuthEmail("adevaldo36@nick.playermusic.local")).toBe("adevaldo36");
  });
  it("valida formato", () => {
    expect(validateNick("adevaldo_36")).toBeNull();
    expect(validateNick("ab")).not.toBeNull();
    expect(validateNick("joão")).not.toBeNull();
    expect(validateNick("a..b")).not.toBeNull();
  });
});

describe("offline autorizado", () => {
  it("só baixa própria/autorizada/demo, nunca local de novo nem fonte desconhecida", () => {
    expect(canDownloadOffline(track({ source: "cloud" }))).toBe(true);
    expect(canDownloadOffline(track({ source: "official" }))).toBe(true);
    expect(canDownloadOffline(track({ source: "demo" }))).toBe(true);
    expect(canDownloadOffline(track({ source: "local" }))).toBe(false);
  });
  it("resume espaço por origem", () => {
    const r = summarizeOffline([
      { blob: new Blob(["1234"]), origin: "imported" },
      { blob: new Blob(["123456"]), origin: "official" },
    ]);
    expect(r.count).toBe(2);
    expect(r.totalBytes).toBe(10);
    expect(r.byOrigin.imported.bytes).toBe(4);
    expect(formatBytes(1048576)).toBe("1.00 MB");
  });
});

describe("Sertanejo do Momento original", () => {
  it("vem com 3 faixas originais embutidas offline", () => {
    expect(SERTANEJO_TRACKS).toHaveLength(3);
    expect(
      SERTANEJO_TRACKS.every((t) => t.genre === "Sertanejo" && t.license?.includes("original")),
    ).toBe(true);
    expect(SERTANEJO_TRACKS.map((t) => t.title)).toContain("Sertanejo do Momento (Original)");
    expect(sertanejoTracks(SERTANEJO_TRACKS)).toHaveLength(3);
  });
  it("detecta por gênero/pasta/playlist, não por artista famoso", () => {
    expect(isSertanejoTrack(track({ genre: "Sertanejo Universitário" }))).toBe(true);
    expect(isSertanejoTrack(track({ path: "Sertanejo/minha.mp3" }))).toBe(true);
    expect(isSertanejoTrack(track({ artist: "Artista Famoso", title: "Qualquer" }))).toBe(false);
  });
});
