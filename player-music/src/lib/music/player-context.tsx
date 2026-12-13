import type React from "react";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { DEMO_TRACKS, SERTANEJO_TRACKS } from "./catalog";
import { moveItem, nextIndex, parseFileName, prevIndex, shuffleQueue } from "./queue";
import { nativeMedia } from "./native-media";
import { nativeFolder } from "./native-folder";
import { trackVisualStore } from "./track-visual";
import { loadArtistFolderCover } from "./folder-covers";
import { supabase } from "@/integrations/supabase/client";
import { defaultPrefs, fileStore, loadFolderHints, loadPrefs, requestPersistentStorage, saveFolderHints, savePrefs, type Prefs } from "./storage";
import { trackKey } from "./backup";
import { mergeSavedTracks } from "./saved-tracks";
import { canDownloadOffline, offlineRightsMessage } from "./offline";
import { availablePlayback, clearPlaybackMemory, loadPlaybackMemory, savePlaybackMemory } from "./playback-memory";
import type { Playlist, RepeatMode, Track } from "./types";
import { audioMime, fingerprint, formatProblem, readAudioTags, type ImportItem, type ImportProgress, type ImportReport } from "./import";

interface PlayerCtx {
  ready: boolean;
  tracks: Track[];
  byId: (id: string) => Track | undefined;
  queue: string[];
  index: number;
  current: Track | null;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  prefs: Prefs;
  backgroundPlayback: boolean;
  setBackgroundPlayback: (enabled: boolean) => void;
  autoNext: boolean;
  setAutoNext: (enabled: boolean) => void;
  resumePlayback: boolean;
  setResumePlayback: (enabled: boolean) => void;
  playList: (ids: string[], startId?: string, mode?: "ordered" | "shuffle") => void;
  toggle: () => void;
  next: () => void;
  prev: () => void;
  seek: (t: number) => void;
  setVolume: (v: number) => void;
  toggleShuffle: () => void;
  cycleRepeat: () => void;
  addToQueue: (id: string) => void;
  addManyToQueue: (ids: string[]) => void;
  removeFromQueue: (pos: number) => void;
  playAt: (pos: number) => void;
  importFiles: (files: FileList | File[]) => Promise<ImportReport>;
  importItems: (items: ImportItem[], opts?: { signal?: AbortSignal; onProgress?: (p: ImportProgress) => void; quiet?: boolean }) => Promise<ImportReport>;
  saveTrackToCloud: (id: string) => Promise<void>;
  saveFolderToCloud: (folderName: string, trackIds: string[]) => Promise<void>;
  shareTrack: (id: string) => Promise<void>;
  saveTrackLocally: (id: string, opts?: { confirmedRights?: boolean }) => Promise<void>;
  removeOfflineDownload: (id: string) => Promise<void>;
  removeTrack: (id: string) => Promise<void>;
  toggleFavorite: (id: string) => void;
  isFavorite: (id: string) => boolean;
  createPlaylist: (name: string) => Playlist;
  renamePlaylist: (id: string, name: string) => void;
  deletePlaylist: (id: string) => void;
  addToPlaylist: (pid: string, tid: string) => void;
  removeFromPlaylist: (pid: string, tid: string) => void;
  setTheme: (t: "dark" | "light") => void;
  setPrivateMode: (enabled: boolean) => void;
  clearRecent: () => void;
  clearUpcoming: () => void;
  moveInQueue: (pos: number, dir: -1 | 1) => void;
  /** Anexa pastas/caminhos recuperados da conta e aplica playlists e favoritos restaurados. */
  applyRestoredLibrary: (r: { folderInfo: Array<{ id: string; folderName?: string | undefined; path?: string | undefined }>; playlists: Playlist[]; favorites: string[] }) => void;
}

// Mantém o mesmo contexto entre recarregamentos de módulo (HMR), evitando "usePlayer fora do PlayerProvider".
const g = globalThis as typeof globalThis & { __pmPlayerCtx?: React.Context<PlayerCtx | null> };
const Ctx = g.__pmPlayerCtx ?? (g.__pmPlayerCtx = createContext<PlayerCtx | null>(null));

export function usePlayer() {
  const c = useContext(Ctx);
  if (!c) throw new Error("usePlayer fora do PlayerProvider");
  return c;
}

async function imageBlobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

function probeDuration(url: string, signal?: AbortSignal): Promise<number | undefined> {
  return new Promise((resolve) => {
    const a = new Audio();
    let settled = false;
    const finish = (duration?: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      a.onloadedmetadata = null;
      a.onerror = null;
      a.removeAttribute("src");
      a.load();
      resolve(duration);
    };
    const cancel = () => finish();
    const timer = setTimeout(cancel, 15000);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) { finish(); return; }
    a.preload = "metadata";
    a.onloadedmetadata = () => finish(isFinite(a.duration) ? a.duration : undefined);
    a.onerror = () => finish();
    a.src = url;
  });
}

async function fetchOfficialTracks(): Promise<Track[]> {
  const { data, error } = await supabase.from("public_music").select("*").eq("published", true).order("created_at", { ascending: false });
  if (error || !data) return [];
  return data.map((row) => {
    const { data: url } = supabase.storage.from("player-public-music").getPublicUrl(row.storage_path);
    return { id: `official-${row.id}`, title: row.title, artist: row.artist, album: row.album ?? undefined,
      duration: row.duration ? Number(row.duration) : undefined, storagePath: row.storage_path, url: url.publicUrl, source: "official" as const };
  });
}

async function fetchCloudTracks(userId: string): Promise<Track[]> {
  const bucket = supabase.storage.from("player-music");
  const files: Array<{ path: string; metadata?: Record<string, unknown> | null }> = [];
  const walk = async (prefix: string, depth = 0): Promise<void> => {
    if (depth > 12) return;
    const { data: objects, error } = await bucket.list(prefix, { limit: 1000, sortBy: { column: "name", order: "asc" } });
    if (error || !objects?.length) return;
    for (const object of objects) {
      if (!object.name) continue;
      const fullPath = `${prefix}/${object.name}`;
      if (object.id === null) await walk(fullPath, depth + 1);
      else files.push({ path: fullPath, metadata: object.metadata as Record<string, unknown> | null });
    }
  };
  await walk(userId);
  if (!files.length) return [];
  const { data: signed, error: signedError } = await bucket.createSignedUrls(files.map((file) => file.path), 60 * 60 * 24);
  if (signedError || !signed) return [];
  return signed.flatMap((entry, i) => {
    if (!entry.signedUrl || !entry.path) return [];
    const meta = (files[i]?.metadata ?? {}) as Record<string, unknown>;
    const fileName = entry.path.split("/").pop() ?? "Música";
    const folderFromPath = entry.path.split("/").slice(-2, -1)[0];
    return [{
      id: typeof meta["fingerprint"] === "string" ? `cloud-${meta["fingerprint"]}` : `cloud-${entry.path}`,
      title: typeof meta["title"] === "string" ? meta["title"] : fileName.replace(/\.[^.]+$/, ""),
      artist: typeof meta["artist"] === "string" ? meta["artist"] : folderFromPath ?? "Biblioteca na nuvem",
      album: typeof meta["album"] === "string" ? meta["album"] : undefined,
      duration: typeof meta["duration"] === "number" ? meta["duration"] : undefined,
      fingerprint: typeof meta["fingerprint"] === "string" ? meta["fingerprint"] : undefined,
      path: typeof meta["originalPath"] === "string" ? meta["originalPath"] : entry.path.split("/").slice(2).join("/"),
      folderName: typeof meta["folderName"] === "string" ? meta["folderName"] : folderFromPath,
      storagePath: entry.path,
      url: entry.signedUrl,
      source: "cloud" as const,
    }];
  });
}

/** Anexa as pastas já conhecidas às faixas que chegaram sem essa informação (ex.: lista da nuvem). */
function withFolderHints(list: Track[]): Track[] {
  const hints = loadFolderHints();
  if (Object.keys(hints).length === 0) return list;
  return list.map((t) => {
    if (t.folderName || t.path) return t;
    const h = hints[trackKey(t)];
    return h ? { ...t, folderName: h.folderName, path: h.path } : t;
  });
}

export function PlayerProvider({ children }: { children: ReactNode }) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [ready, setReady] = useState(false);
  const [localTracks, setLocalTracks] = useState<Track[]>([]);
  const [officialTracks, setOfficialTracks] = useState<Track[]>([]);
  const [prefs, setPrefs] = useState<Prefs>(defaultPrefs);
  const [queue, setQueue] = useState<string[]>([]);
  const [index, setIndex] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [resumePlayback, setResumePlaybackState] = useState(true);
  const resumeEnabled = useRef(true);
  const playbackRestored = useRef(false);
  const sourceId = useRef<string | null>(null);
  const pendingResume = useRef<{ trackId: string; position: number; wasPlaying: boolean } | null>(null);
  const setResumePlayback = useCallback((enabled: boolean) => {
    resumeEnabled.current = enabled;
    setResumePlaybackState(enabled);
    try { localStorage.setItem("player-music-resume-playback", String(enabled)); } catch { /* opcional */ }
    if (!enabled) { clearPlaybackMemory(); pendingResume.current = null; }
  }, []);
  const [backgroundPlayback, setBackgroundPlaybackState] = useState(true);
  const [autoNext, setAutoNextState] = useState(true);
  useEffect(() => { try { setAutoNextState(localStorage.getItem("player-music-auto-next") !== "false"); } catch { /* padrão */ } }, []);
  const setAutoNext = useCallback((enabled: boolean) => { setAutoNextState(enabled); try { localStorage.setItem("player-music-auto-next", String(enabled)); } catch { /* preferência opcional */ } }, []);
  const [backgroundPreferenceReady, setBackgroundPreferenceReady] = useState(false);
  const [backgroundArtwork, setBackgroundArtwork] = useState<{ base64: string; mime: string } | undefined>();
  useEffect(() => {
    try { setBackgroundPlaybackState(localStorage.getItem("player-music-background-playback") !== "false"); } catch { /* mantém ativado por padrão */ }
    setBackgroundPreferenceReady(true);
  }, []);
  const setBackgroundPlayback = useCallback((enabled: boolean) => {
    setBackgroundPlaybackState(enabled);
    try { localStorage.setItem("player-music-background-playback", String(enabled)); } catch { /* preferência opcional */ }
  }, []);
  useEffect(() => {
    if (!nativeFolder) return;
    void nativeFolder.restore().then(({ folders }) => {
      if (folders.some((folder) => !folder.granted)) toast.warning("O acesso a uma pasta foi perdido. As cópias salvas continuam disponíveis; para importar novamente, escolha a pasta em Importar músicas.");
    }).catch(() => {});
  }, []);

  const [demosOn, setDemosOn] = useState(true);
  useEffect(() => {
    supabase.from("app_settings").select("value").eq("key", "demo_tracks_enabled").maybeSingle()
      .then(({ data }) => { if (data && data.value === false) setDemosOn(false); }, () => {});
  }, []);
  const tracks = useMemo(() => prefs.privateMode ? [...localTracks, ...SERTANEJO_TRACKS.filter((t) => !localTracks.some((local) => local.id === t.id))] : [...localTracks, ...officialTracks, ...SERTANEJO_TRACKS.filter((t) => !localTracks.some((local) => local.id === t.id)), ...(demosOn ? DEMO_TRACKS : [])], [localTracks, officialTracks, demosOn, prefs.privateMode]);
  const map = useMemo(() => new Map(tracks.map((t) => [t.id, t])), [tracks]);
  const byId = useCallback((id: string) => map.get(id), [map]);
  const tracksRef = useRef<Track[]>([]);
  tracksRef.current = tracks;
  const currentId = queue[index] ?? null;
  const current = currentId ? map.get(currentId) ?? null : null;

  // refs para handlers do elemento de áudio
  const stateRef = useRef({ queue, index, repeat: prefs.repeat, autoNext });
  stateRef.current = { queue, index, repeat: prefs.repeat, autoNext };

  // Carregar preferências e arquivos
  useEffect(() => {
    try { resumeEnabled.current = localStorage.getItem("player-music-resume-playback") !== "false"; } catch { /* padrão */ }
    setResumePlaybackState(resumeEnabled.current);
    setPrefs(loadPrefs());
    // Os metadados já são extraídos na importação. Reprocessar cada MP3 e
    // regravar o IndexedDB a cada abertura bloqueava aparelhos com bibliotecas grandes.
    // Carregue as cópias locais primeiro, sem aguardar rede/login.
    let active = true;
    void fileStore.all()
      .then((files) => {
        if (!active) return;
        const local: Track[] = files
          .sort((a, b) => b.addedAt - a.addedAt)
          .map((f) => ({
            id: f.id, title: f.title, artist: f.artist, album: f.album, genre: f.genre, license: f.license,
            duration: f.duration, fingerprint: f.fingerprint, path: f.path,
            folderName: f.folderName, storagePath: f.storagePath,
            sizeBytes: f.blob?.size, offlineOrigin: f.origin ?? "imported", downloadedAt: f.downloadedAt ?? f.addedAt,
            url: URL.createObjectURL(f.blob), source: "local" as const,
          }));
        setLocalTracks((current) => mergeSavedTracks(withFolderHints(local), current));
      })
      .catch(() => { if (active) toast.error("Não foi possível abrir os arquivos salvos neste aparelho."); })
      .finally(() => { if (active) setReady(true); });

    // Catálogo oficial é público: carregar para todos, mesmo sem login.
    void fetchOfficialTracks().then((list) => { if (active) setOfficialTracks(list); }).catch(() => {});

    // Sincronização da nuvem não deve atrasar o acesso às músicas offline.
    void supabase.auth.getUser()
      .then(({ data }) => data.user ? fetchCloudTracks(data.user.id) : [])
      .then((cloud) => {
        if (active && cloud.length) {
          setLocalTracks((current) => mergeSavedTracks(current, withFolderHints(cloud)));
        }
      })
      .catch(() => {});
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!ready || playbackRestored.current) return;
    playbackRestored.current = true;
    if (!resumeEnabled.current) return;
    const saved = loadPlaybackMemory();
    const restored = saved && availablePlayback(saved, tracks.map((track) => track.id));
    if (!restored) return;
    pendingResume.current = restored;
    setQueue(restored.queue);
    setIndex(restored.queue.indexOf(restored.trackId));
  }, [ready, tracks]);

  // Atualiza a biblioteca quando o usuário entra ou sai da conta.
  useEffect(() => {
    const { data } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === "SIGNED_IN" && session?.user) {
        void fetchCloudTracks(session.user.id).then((cloud) =>
          setLocalTracks((current) => mergeSavedTracks(current.filter((t) => t.source !== "cloud"), withFolderHints(cloud))),
        );
      }
      if (event === "SIGNED_OUT") {
        setLocalTracks((current) => current.filter((t) => t.source !== "cloud"));
      }
    });
    return () => data.subscription.unsubscribe();
  }, []);

  const updatePrefs = useCallback((fn: (p: Prefs) => Prefs) => {
    setPrefs((p) => {
      const n = fn(p);
      if (!savePrefs(n)) toast.error("Não foi possível salvar suas preferências neste dispositivo.");
      return n;
    });
  }, []);

  /** Anexa pastas/caminhos vindos da conta e aplica playlists e favoritos restaurados. */
  const applyRestoredLibrary = useCallback((r: { folderInfo: Array<{ id: string; folderName?: string | undefined; path?: string | undefined }>; playlists: Playlist[]; favorites: string[] }) => {
    if (r.folderInfo.length) {
      const fixes = new Map(r.folderInfo.map((f) => [f.id, f]));
      const hints = loadFolderHints();
      for (const t of localRef.current) {
        const f = fixes.get(t.id);
        if (f) hints[trackKey(t)] = { folderName: f.folderName, path: f.path };
      }
      if (!saveFolderHints(hints)) toast.error("Não foi possível guardar a lista de pastas neste aparelho.");
      setLocalTracks((current) => current.map((t) => {
        const f = fixes.get(t.id);
        return f ? { ...t, folderName: f.folderName, path: f.path } : t;
      }));
    }
    updatePrefs((p) => ({ ...p, playlists: r.playlists, favorites: r.favorites }));
  }, [updatePrefs]);

  // Tema
  useEffect(() => {
    document.documentElement.classList.toggle("dark", prefs.theme === "dark");
  }, [prefs.theme]);

  // Elemento de áudio único
  useEffect(() => {
    const a = new Audio();
    // Não pré-carrega a faixa inteira ao abrir o app: em bibliotecas grandes isso
    // disputa memória e rede com a interface. O navegador carrega ao iniciar a reprodução.
    a.preload = "metadata";
    audioRef.current = a;
    let lastSaved = -1;
    const remember = () => {
      const { queue: q, index: i } = stateRef.current;
      const trackId = q[i];
      if (!playbackRestored.current || !resumeEnabled.current || !trackId || sourceId.current !== trackId || pendingResume.current) return;
      savePlaybackMemory({ queue: q, trackId, position: Math.max(0, a.currentTime), wasPlaying: !a.paused && !a.ended });
    };
    a.ontimeupdate = () => {
      setCurrentTime(a.currentTime);
      if (Math.floor(a.currentTime) !== lastSaved) { lastSaved = Math.floor(a.currentTime); remember(); }
    };
    a.onseeked = remember;
    a.onloadedmetadata = () => {
      const pending = pendingResume.current;
      if (!pending || pending.trackId !== sourceId.current) return;
      const position = Number.isFinite(a.duration) ? Math.min(pending.position, Math.max(0, a.duration - 0.01)) : pending.position;
      a.currentTime = position;
      setCurrentTime(position);
      pendingResume.current = null;
      if (pending.wasPlaying) {
        wantPlay.current = true;
        void a.play().catch(() => { wantPlay.current = false; setIsPlaying(false); });
      }
    };
    a.ondurationchange = () => setDuration(isFinite(a.duration) ? a.duration : 0);
    a.onplay = () => { setIsPlaying(true); remember(); };
    a.onpause = () => { setIsPlaying(false); remember(); };
    const onVisibility = () => { if (document.visibilityState === "hidden") remember(); };
    window.addEventListener("pagehide", remember);
    document.addEventListener("visibilitychange", onVisibility);
    a.onended = () => {
      const { queue: q, index: i, repeat, autoNext: shouldAutoNext } = stateRef.current;
      if (repeat === "one") {
        a.currentTime = 0;
        void a.play();
        return;
      }
      if (!shouldAutoNext) { setIsPlaying(false); wantPlay.current = false; return; }
      const n = nextIndex(q.length, i, repeat);
      if (n === null) {
        wantPlay.current = false;
        setIsPlaying(false);
      } else {
        // O áudio pode terminar após uma pausa/retomada do Android. Reafirma
        // a intenção de continuar antes de trocar o índice da faixa.
        wantPlay.current = true;
        if (n === i) {
          // Em "repetir todas", uma fila com apenas uma música deve reiniciar.
          a.currentTime = 0;
          void a.play().catch(() => {
            wantPlay.current = false;
            setIsPlaying(false);
            toast.error("Não foi possível reiniciar a música automaticamente.");
          });
        } else {
          setIndex(n);
        }
      }
    };
    a.onerror = () => {
      if (!a.src) return;
      toast.error("Este arquivo não pôde ser reproduzido (formato não suportado ou corrompido). Pulando.");
      const { queue: q, index: i } = stateRef.current;
      const n = nextIndex(q.length, i, "off");
      if (n !== null) setIndex(n);
      else setIsPlaying(false);
    };
    return () => {
      remember();
      window.removeEventListener("pagehide", remember);
      document.removeEventListener("visibilitychange", onVisibility);
      a.onpause = null;
      a.pause();
      a.src = "";
    };
  }, []);

  useEffect(() => {
    if (audioRef.current) audioRef.current.volume = prefs.volume;
  }, [prefs.volume]);

  // Trocar faixa
  const wantPlay = useRef(false);
  useEffect(() => {
    const a = audioRef.current;
    if (!a) return;
    if (!current) {
      sourceId.current = null;
      a.pause();
      a.removeAttribute("src");
      setCurrentTime(0);
      setDuration(0);
      return;
    }
    if (a.src !== new URL(current.url, location.href).href) {
      sourceId.current = current.id;
      if (pendingResume.current && pendingResume.current.trackId !== current.id) pendingResume.current = null;
      a.src = current.url;
      setCurrentTime(0);
    }
    if (wantPlay.current) {
      a.play().catch((e) => {
        if (e?.name !== "AbortError") toast.error("O navegador bloqueou a reprodução. Toque em play novamente.");
      });
    }
    updatePrefs((p) => ({ ...p, recent: [current.id, ...p.recent.filter((r) => r !== current.id)].slice(0, 12) }));
  }, [current?.id, current?.url]); // eslint-disable-line react-hooks/exhaustive-deps

  const playList = useCallback(
    (ids: string[], startId?: string, mode?: "ordered" | "shuffle") => {
      if (!ids.length) return;
      const shuffled = mode ? mode === "shuffle" : prefs.shuffle;
      const q = shuffled ? shuffleQueue(ids, startId ?? (mode === "shuffle" ? null : ids[0] ?? null)) : [...ids];
      const start = startId ?? q[0];
      if (!start) return;
      if (mode) updatePrefs((p) => ({ ...p, shuffle: shuffled }));
      wantPlay.current = true;
      setQueue(q);
      const i = q.indexOf(start);
      setIndex(i < 0 ? 0 : i);
      const a = audioRef.current;
      if (a && queue[index] === start) {
        a.currentTime = 0;
        void a.play().catch(() => {});
      }
    },
    [prefs.shuffle, queue, index, updatePrefs],
  );

  const toggle = useCallback(() => {
    const a = audioRef.current;
    if (!a) return;
    if (!current) {
      playList(tracks.map((t) => t.id));
      return;
    }
    wantPlay.current = true;
    if (a.paused) a.play().catch(() => toast.error("Não foi possível reproduzir esta faixa."));
    else {
      wantPlay.current = false;
      a.pause();
    }
  }, [current, tracks, playList]);

  const next = useCallback(() => {
    const n = nextIndex(queue.length, index, prefs.repeat === "one" ? "all" : prefs.repeat);
    if (n !== null) {
      wantPlay.current = true;
      setIndex(n);
    }
  }, [queue.length, index, prefs.repeat]);

  const prev = useCallback(() => {
    const a = audioRef.current;
    if (a && a.currentTime > 3) {
      a.currentTime = 0;
      return;
    }
    wantPlay.current = true;
    setIndex(prevIndex(queue.length, index, prefs.repeat === "one" ? "all" : prefs.repeat));
  }, [queue.length, index, prefs.repeat]);

  // Conta saltos na barra para reenviar a posição ao cartão de mídia do Android.
  const [seekTick, setSeekTick] = useState(0);
  const seek = useCallback((t: number) => {
    const a = audioRef.current;
    if (a && isFinite(t)) {
      a.currentTime = t;
      setCurrentTime(t);
      setSeekTick((n) => n + 1);
    }
  }, []);

  // Media Session API
  useEffect(() => {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    const ms = navigator.mediaSession;
    ms.metadata = current ? new MediaMetadata({ title: current.title, artist: current.artist, album: "Player Music", artwork: backgroundArtwork ? [{ src: `data:${backgroundArtwork.mime};base64,${backgroundArtwork.base64}`, sizes: "512x512", type: backgroundArtwork.mime }] : [] }) : null;
    const set = (a: MediaSessionAction, h: MediaSessionActionHandler | null) => {
      try {
        ms.setActionHandler(a, h);
      } catch {
        /* ação não suportada */
      }
    };
    set("play", () => {
      const audio = audioRef.current;
      if (!audio || !current) return;
      wantPlay.current = true;
      if (audio.paused) void audio.play().catch(() => {
        setIsPlaying(false);
        toast.error("Não foi possível retomar a reprodução. Abra o player e tente novamente.");
      });
    });
    set("pause", () => {
      wantPlay.current = false;
      audioRef.current?.pause();
    });
    set("nexttrack", () => next());
    set("previoustrack", () => prev());
    set("seekto", (d) => d.seekTime !== undefined && seek(d.seekTime));
  }, [current, backgroundArtwork, toggle, next, prev, seek]);

  useEffect(() => {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    navigator.mediaSession.playbackState = isPlaying ? "playing" : "paused";
    if (duration > 0 && navigator.mediaSession.setPositionState) {
      try {
        navigator.mediaSession.setPositionState({ duration, position: Math.min(currentTime, duration), playbackRate: 1 });
      } catch {
        /* ignore */
      }
    }
  }, [isPlaying, duration, Math.floor(currentTime)]); // eslint-disable-line react-hooks/exhaustive-deps

  // Capa da música enviada à notificação e à tela bloqueada do Android.
  useEffect(() => {
    let active = true;
    setBackgroundArtwork(undefined);
    if (!current) return () => { active = false; };
    void (async () => {
      let blob: Blob | undefined;
      try {
        const saved = await trackVisualStore.get(current.fingerprint ?? current.id);
        if (saved?.kind === "image") blob = saved.blob;
      } catch { /* tenta a foto da pasta do cantor */ }
      if (!blob) {
        let coverUrl: string | null = null;
        try {
          coverUrl = await loadArtistFolderCover(current.artist);
          if (coverUrl) {
            const response = await fetch(coverUrl);
            if (response.ok) blob = await response.blob();
          }
        } catch { /* a capa é opcional */ }
        finally { if (coverUrl) URL.revokeObjectURL(coverUrl); }
      }
      if (!active || !blob || blob.size > 1024 * 1024 || !blob.type.startsWith("image/")) return;
      try {
        const base64 = await imageBlobToBase64(blob);
        if (active) setBackgroundArtwork({ base64, mime: blob.type });
      } catch { /* a reprodução continua sem capa */ }
    })();
    return () => { active = false; };
  }, [current?.id, current?.artist, current?.fingerprint]);

  // Serviço de mídia nativo (somente no APK Android)
  const actionsRef = useRef({ toggle, next, prev, isPlaying, seek, play: () => {}, pause: () => {} });
  actionsRef.current = {
    toggle, next, prev, isPlaying, seek,
    play: () => {
      const audio = audioRef.current;
      if (!audio || !current) return;
      wantPlay.current = true;
      if (audio.paused) void audio.play().catch(() => {
        setIsPlaying(false);
        toast.error("Não foi possível retomar a reprodução. Abra o player e tente novamente.");
      });
    },
    pause: () => {
      wantPlay.current = false;
      audioRef.current?.pause();
    },
  };
  useEffect(() => {
    if (!nativeMedia || !backgroundPreferenceReady || !backgroundPlayback) return;
    const h = nativeMedia.addListener("action", ({ action, position }) => {
      const a = actionsRef.current;
      if (action === "seek") { if (typeof position === "number" && position >= 0) a.seek(position); return; }
      if (action === "next") a.next();
      else if (action === "previous") a.prev();
      else if (action === "play") a.play();
      else if (action === "pause") a.pause();
    });
    return () => { void h.then((x) => x.remove()).catch(() => {}); };
  }, [backgroundPlayback, backgroundPreferenceReady]);
  useEffect(() => {
    if (!nativeMedia || !backgroundPreferenceReady) return;
    if (!backgroundPlayback || !current) { void nativeMedia.stop().catch(() => {}); return; }
    void nativeMedia
      .update({
        title: current.title,
        artist: current.artist,
        ...(current.album ? { album: current.album } : {}),
        isPlaying,
        position: audioRef.current?.currentTime ?? currentTime,
        duration: Number.isFinite(duration) ? duration : 0,
        ...(backgroundArtwork ? { artworkBase64: backgroundArtwork.base64, artworkMime: backgroundArtwork.mime } : {}),
      })
      .catch(() => {});
  // Atualiza ao trocar faixa, play/pause, duração conhecida, capa ou salto (seek).
  // O Android extrapola a posição sozinho enquanto toca; não é preciso enviar a cada segundo.
  }, [backgroundPlayback, backgroundPreferenceReady, current?.id, isPlaying, backgroundArtwork, Math.round(duration), seekTick]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => { if (nativeMedia) void nativeMedia.stop().catch(() => {}); }, []);

  const localRef = useRef<Track[]>([]);
  localRef.current = localTracks;
  // Mantém a deduplicação entre lotes de importação (inclusive a sincronização
  // faixa a faixa do Android), evitando reler toda a biblioteca a cada música.
  const knownFingerprintsRef = useRef<Set<string> | null>(null);

  /** Importa itens um a um. Cada faixa é salva de forma atômica: cancelar nunca deixa registros pela metade. */
  const importItems = useCallback(
    async (items: ImportItem[], opts: { signal?: AbortSignal; onProgress?: (p: ImportProgress) => void; quiet?: boolean } = {}): Promise<ImportReport> => {
      const probe = document.createElement("audio");
      const report: ImportReport = { found: items.length, imported: 0, importedIds: [], duplicates: 0, skipped: [], cancelled: false };
      // Inicializa o índice de duplicados uma única vez por sessão. Antes, a
      // sincronização Android chamava importItems para cada faixa e relia toda a
      // biblioteca repetidamente, causando lentidão crescente (O(n²)).
      if (!knownFingerprintsRef.current) {
        const known = new Set<string>();
        for (const t of localRef.current) if (t.fingerprint) known.add(t.fingerprint);
        if (localRef.current.some((t) => !t.fingerprint)) {
          try {
            const stored = await fileStore.all();
            for (const f of stored) {
              const fp = f.fingerprint ?? (await fingerprint(f.blob));
              known.add(fp);
              if (!f.fingerprint) await fileStore.put({ ...f, fingerprint: fp });
            }
          } catch { /* segue com os fingerprints disponíveis */ }
        }
        knownFingerprintsRef.current = known;
      }
      const known = knownFingerprintsRef.current!;
      // Solicita persistência uma vez por lote, não uma vez por faixa.
      await requestPersistentStorage().catch(() => false);
      let processed = 0;
      for (const { file, path, folderName } of items) {
        if (opts.signal?.aborted) { report.cancelled = true; break; }
        opts.onProgress?.({ phase: "importando", found: items.length, processed, imported: report.imported, current: path });
        processed++;
        const problem = formatProblem(file.name, file.type, (m) => probe.canPlayType(m));
        if (problem) { report.skipped.push({ path, reason: problem }); continue; }
        let fp: string;
        try {
          fp = await fingerprint(file);
        } catch {
          report.skipped.push({ path, reason: "Erro de leitura do arquivo" });
          continue;
        }
        if (known.has(fp)) { report.duplicates++; report.skipped.push({ path, reason: "Já está na biblioteca (duplicado)" }); continue; }
        const audioFile = new File([file], file.name, { type: audioMime(file.name, file.type) });
        const url = URL.createObjectURL(audioFile);
        const duration = await probeDuration(url, opts.signal);
        if (opts.signal?.aborted) { URL.revokeObjectURL(url); report.cancelled = true; break; }
        if (duration === undefined) {
          URL.revokeObjectURL(url);
          report.skipped.push({ path, reason: "Arquivo corrompido ou codificação não suportada" });
          continue;
        }
        if (opts.signal?.aborted) { URL.revokeObjectURL(url); report.cancelled = true; break; }
        const id = `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const fileMeta = parseFileName(file.name);
        const tags: { title?: string; artist?: string; album?: string; genre?: string } = await readAudioTags(file).catch(() => ({}));
        const meta = {
          ...fileMeta,
          ...(tags.title ? { title: tags.title } : {}),
          ...(tags.artist ? { artist: tags.artist } : {}),
          ...(tags.album ? { album: tags.album } : {}),
          ...(tags.genre ? { genre: tags.genre } : {}),
        };
        const t: Track = { id, ...meta, duration, url, source: "local", fingerprint: fp, path, folderName, sizeBytes: audioFile.size, offlineOrigin: "imported", downloadedAt: Date.now() };
        try {
          // Solicita armazenamento persistente antes de gravar para reduzir a limpeza
          // automática do WebView Android pelo sistema.
          await requestPersistentStorage();
          const storedFile = { id, ...meta, duration, fingerprint: fp, path, folderName, blob: audioFile, addedAt: Date.now(), origin: "imported" as const, downloadedAt: Date.now() };
          await fileStore.put(storedFile);
          // Confirma a gravação lendo o registro de volta antes de contar como importado.
          const verified = await fileStore.get(id);
          if (!verified?.blob || verified.blob.size !== audioFile.size) {
            await fileStore.remove(id).catch(() => {});
            throw new Error("A gravação não foi confirmada");
          }
        } catch {
          URL.revokeObjectURL(url);
          report.skipped.push({ path, reason: "O Android não confirmou que a música foi salva. Verifique o espaço livre e tente novamente." });
          continue;
        }
        known.add(fp);
        report.imported++; report.importedIds.push(id);
        setLocalTracks((p) => [t, ...p]);
      }
      opts.onProgress?.({ phase: "concluido", found: items.length, processed, imported: report.imported });
      return report;
    },
    [],
  );

  const saveTrackToCloud = useCallback(async (id: string) => {
    const track = localRef.current.find((t) => t.id === id);
    if (!track || track.source !== "local") return;
    const { data: auth, error: authError } = await supabase.auth.getUser();
    if (authError || !auth.user) {
      toast.error("Entre na sua conta para salvar músicas na nuvem.");
      throw new Error("Entre na sua conta para salvar músicas.");
    }
    toast.info("Enviando música para a nuvem…");
    try {
      const stored = (await fileStore.all()).find((f) => f.id === id);
      const response = stored ? stored.blob : await fetch(track.url).then((r) => {
        if (!r.ok) throw new Error("Não foi possível ler o arquivo importado.");
        return r.blob();
      });
      const originalPath = (stored?.path ?? track.path ?? `${track.title}.${(response.type || "").includes("mpeg") ? "mp3" : "audio"}`).replace(/\\\\/g, "/");
      const safeSegment = (value: string) => value.replace(/[\\\\:*?"<>|]/g, "_").trim() || "Sem nome";
      const pathParts = originalPath.split("/").filter(Boolean);
      const folder = safeSegment(track.folderName || track.artist || "Artistas");
      const relativeParts = pathParts.length > 1 ? pathParts : [safeSegment(pathParts[0] || track.title)];
      const hasFolder = relativeParts[0]?.toLocaleLowerCase("pt-BR") === folder.toLocaleLowerCase("pt-BR");
      const preservedPath = hasFolder ? relativeParts.map(safeSegment).join("/") : [folder, ...relativeParts.map(safeSegment)].join("/");
      const storagePath = `${auth.user.id}/${preservedPath}`;
      const { error: uploadError } = await supabase.storage.from("player-music").upload(storagePath, response, {
        upsert: true,
        contentType: response.type || "application/octet-stream",
        metadata: { title: track.title, artist: track.artist, album: track.album, duration: track.duration, fingerprint: track.fingerprint, originalPath, folderName: track.folderName || track.artist },
      });
      if (uploadError) throw uploadError;
      if (stored) await fileStore.put({ ...stored, storagePath });
      setLocalTracks((current) => current.map((t) => t.id === id ? { ...t, storagePath } : t));
      toast.success("Música salva na conta e mantida neste aparelho.");
    } catch (error) {
      const message = error instanceof Error ? error.message : "Falha ao salvar na nuvem.";
      toast.error(message);
      throw error;
    }
  }, []);

  const saveFolderToCloud = useCallback(async (folderName: string, trackIds: string[]) => {
    const uniqueIds = [...new Set(trackIds)];
    if (!uniqueIds.length) { toast.error("Esta pasta não tem músicas para enviar."); return; }
    const { data: auth, error } = await supabase.auth.getUser();
    if (error || !auth.user) {
      toast.error("Entre na sua conta para guardar esta pasta na nuvem.");
      throw new Error("Login necessário para salvar na nuvem.");
    }
    const available = uniqueIds.filter((id) => localRef.current.some((track) => track.id === id && track.source === "local"));
    if (!available.length) { toast.info("As músicas desta pasta já estão na nuvem ou não são arquivos locais."); return; }
    toast.info(`Enviando a pasta “${folderName}” para sua nuvem…`);
    let uploaded = 0;
    for (const id of available) {
      await saveTrackToCloud(id);
      uploaded++;
    }
    toast.success(`Pasta “${folderName}” salva na nuvem: ${uploaded} música(s). Nomes e organização preservados.`);
  }, [saveTrackToCloud]);

  const shareTrack = useCallback(async (id: string) => {
    if (prefs.privateMode) { toast.error("Modo privado/pessoal ligado: compartilhar está desativado."); return; }
    const track = localRef.current.find((item) => item.id === id);
    if (!track || track.source === "demo") {
      toast.error("Só é possível compartilhar músicas adicionadas por você.");
      return;
    }
    try {
      const stored = (await fileStore.all()).find((item) => item.id === id);
      let blob: Blob;
      if (stored?.blob) blob = stored.blob;
      else {
        const response = await fetch(track.url);
        if (!response.ok) throw new Error("Não foi possível abrir o arquivo de áudio.");
        blob = await response.blob();
      }
      const cleanName = (track.title || "musica").replace(/[\\/:*?"<>|]/g, "_").slice(0, 90);
      const extension = (stored?.path ?? track.path ?? track.title).match(/\\.([a-z0-9]{2,5})$/i)?.[1]?.toLowerCase() ?? (blob.type.includes("mpeg") ? "mp3" : "audio");
      const file = new File([blob], `${cleanName}.${extension}`, { type: blob.type || "audio/mpeg" });
      if (typeof navigator !== "undefined" && navigator.share && (!navigator.canShare || navigator.canShare({ files: [file] }))) {
        await navigator.share({ title: track.title, text: `Compartilhando "${track.title}" — ${track.artist}`, files: [file] });
        toast.success("Música compartilhada. Não precisa entrar em uma conta.");
        return;
      }
      const url = URL.createObjectURL(file);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = file.name;
      anchor.click();
      URL.revokeObjectURL(url);
      toast.info("O arquivo foi baixado. Anexe-o à conversa para compartilhar.");
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") return;
      const message = error instanceof Error ? error.message : "Falha ao compartilhar música.";
      toast.error(message);
      throw error;
    }
  }, [prefs.privateMode]);
  const saveTrackLocally = useCallback(async (id: string, opts?: { confirmedRights?: boolean }) => {
    const track = tracksRef.current.find((t) => t.id === id) ?? localRef.current.find((t) => t.id === id);
    if (!track) return;
    if (track.source === "local") {
      await requestPersistentStorage();
      toast.success("Esta música já está salva neste aparelho para ouvir offline.");
      return;
    }
    if (!canDownloadOffline(track)) {
      toast.error("Download offline só para músicas suas, da sua conta ou autorizadas/licenciadas.");
      return;
    }
    if (!opts?.confirmedRights && typeof window !== "undefined" && !window.confirm(offlineRightsMessage(track))) return;
    try {
      await requestPersistentStorage();
      const response = await fetch(track.url);
      if (!response.ok) throw new Error("Não foi possível baixar a música para este aparelho. Confira a conexão e tente novamente.");
      const blob = await response.blob();
      if (!blob.size || (blob.type && !blob.type.startsWith("audio/") && blob.type !== "application/octet-stream")) {
        throw new Error("O arquivo baixado não parece ser áudio válido.");
      }
      if (navigator.storage?.estimate) {
        const estimate = await navigator.storage.estimate();
        if (typeof estimate.quota === "number" && typeof estimate.usage === "number" && estimate.usage + blob.size > estimate.quota) {
          throw new Error("Não há espaço suficiente neste aparelho para baixar esta música.");
        }
      }
      const downloadedAt = Date.now();
      const origin = track.source;
      await fileStore.put({
        id: track.id, title: track.title, artist: track.artist, album: track.album, genre: track.genre,
        license: track.license, duration: track.duration, fingerprint: track.fingerprint, path: track.path,
        folderName: track.folderName, storagePath: track.storagePath, blob, addedAt: downloadedAt,
        origin, downloadedAt,
      });
      const verified = await fileStore.get(track.id);
      if (!verified?.blob || verified.blob.size !== blob.size) {
        await fileStore.remove(track.id).catch(() => {});
        throw new Error("O download não foi confirmado neste aparelho.");
      }
      const url = URL.createObjectURL(blob);
      setLocalTracks((list) => {
        const downloaded: Track = { ...track, source: "local", url, sizeBytes: blob.size, offlineOrigin: origin, downloadedAt };
        return list.some((t) => t.id === id) ? list.map((t) => t.id === id ? downloaded : t) : [downloaded, ...list];
      });
      toast.success("Música baixada para ouvir sem internet.");
    } catch (error) { toast.error(error instanceof Error ? error.message : "Não foi possível salvar neste aparelho."); }
  }, []);

  const removeOfflineDownload = useCallback(async (id: string) => {
    const track = tracksRef.current.find((t) => t.id === id) ?? localRef.current.find((t) => t.id === id);
    if (!track || track.source !== "local") return;
    try {
      await fileStore.remove(id);
      URL.revokeObjectURL(track.url);
      const origin = track.offlineOrigin ?? "imported";
      if (origin === "official") {
        // A faixa oficial continua no catálogo online; só sai a cópia offline.
        setLocalTracks((list) => list.filter((t) => t.id !== id));
      } else if (origin === "cloud" && track.storagePath) {
        const { data } = await supabase.auth.getUser();
        const cloud = data.user ? await fetchCloudTracks(data.user.id) : [];
        const remote = cloud.find((t) => t.id === id || t.storagePath === track.storagePath);
        setLocalTracks((list) => remote ? list.map((t) => t.id === id ? remote : t) : list.filter((t) => t.id !== id));
      } else {
        // Importada/demo: apagar o download remove a cópia do aplicativo.
        setLocalTracks((list) => list.filter((t) => t.id !== id));
        setQueue((q) => q.filter((x) => x !== id));
        updatePrefs((p) => ({
          ...p,
          favorites: p.favorites.filter((f) => f !== id),
          recent: p.recent.filter((f) => f !== id),
          playlists: p.playlists.map((pl) => ({ ...pl, trackIds: pl.trackIds.filter((x) => x !== id) })),
        }));
      }
      toast.success("Download apagado. Espaço liberado neste aparelho.");
    } catch {
      toast.error("Não foi possível apagar o download.");
    }
  }, [updatePrefs]);

  const importFiles = useCallback(
    async (files: FileList | File[]) => {
      const items = Array.from(files).map((file) => ({ file, path: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name }));
      const r = await importItems(items);
      if (r.imported) {
        // Reforça a persistência do IndexedDB para reduzir o risco de o navegador
        // remover os áudios importados automaticamente quando faltar espaço.
        await requestPersistentStorage();
        toast.success(`${r.imported} faixa(s) importada(s) e salva(s) neste aparelho.`);
      }
      if (r.duplicates) toast.info(`${r.duplicates} já estava(m) na biblioteca.`);
      const other = r.skipped.length - r.duplicates;
      if (other) toast.error(`${other} arquivo(s) ignorado(s): ${r.skipped.find((s) => !s.reason.includes("duplicado"))?.reason}.`);
      return r;
    },
    [importItems],
  );

  const removeTrack = useCallback(
    async (id: string) => {
      const t = map.get(id);
      if (!t || (t.source !== "local" && t.source !== "cloud")) return;
      if (t.source === "cloud" && t.storagePath) {
        const { error } = await supabase.storage.from("player-music").remove([t.storagePath]);
        if (error) { toast.error("Não foi possível remover a música da nuvem."); return; }
      } else {
        try { await fileStore.remove(id); } catch { /* pode não estar salvo */ }
        if (t.fingerprint) knownFingerprintsRef.current?.delete(t.fingerprint);
      }
      URL.revokeObjectURL(t.url);
      setLocalTracks((p) => p.filter((x) => x.id !== id));
      setQueue((q) => {
        const pos = q.indexOf(id);
        if (pos === -1) return q;
        const nq = q.filter((x) => x !== id);
        setIndex((i) => (pos < i ? i - 1 : Math.min(i, Math.max(nq.length - 1, 0))));
        return nq;
      });
      updatePrefs((p) => ({
        ...p,
        favorites: p.favorites.filter((f) => f !== id),
        recent: p.recent.filter((f) => f !== id),
        playlists: p.playlists.map((pl) => ({ ...pl, trackIds: pl.trackIds.filter((x) => x !== id) })),
      }));
      toast.success("Faixa removida.");
    },
    [map, updatePrefs],
  );

  const value: PlayerCtx = {
    ready, tracks, byId, queue, index, current, isPlaying, currentTime, duration, prefs,
    backgroundPlayback, setBackgroundPlayback, autoNext, setAutoNext,
    resumePlayback, setResumePlayback,
    playList, toggle, next, prev, seek,
    setVolume: (v) => updatePrefs((p) => ({ ...p, volume: Math.max(0, Math.min(1, v)) })),
    toggleShuffle: () => {
      const on = !prefs.shuffle;
      updatePrefs((p) => ({ ...p, shuffle: on }));
      if (on && queue.length > 1) {
        const q = shuffleQueue(queue, currentId);
        setQueue(q);
        setIndex(0);
      }
    },
    cycleRepeat: () => updatePrefs((p) => ({ ...p, repeat: ({ off: "all", all: "one", one: "off" } as Record<RepeatMode, RepeatMode>)[p.repeat] })),
    addToQueue: (id) => {
      if (!queue.length) return playList([id]);
      setQueue((q) => [...q, id]);
      toast.success("Adicionada à fila.");
    },
    addManyToQueue: (ids) => {
      const uniqueIds = [...new Set(ids)].filter((id) => map.has(id));
      if (!uniqueIds.length) { toast.message("Esta pasta não tem músicas disponíveis para adicionar."); return; }
      if (!queue.length) { playList(uniqueIds); toast.success(`${uniqueIds.length} música(s) adicionada(s) à sequência.`); return; }
      const upcoming = new Set(queue);
      const additions = uniqueIds.filter((id) => !upcoming.has(id));
      if (!additions.length) { toast.message("As músicas desta pasta já estão na sequência."); return; }
      setQueue((q) => [...q, ...additions]);
      toast.success(`${additions.length} música(s) adicionada(s) à sequência.`);
    },
    removeFromQueue: (pos) => {
      if (pos === index) return;
      setQueue((q) => q.filter((_, i) => i !== pos));
      if (pos < index) setIndex((i) => i - 1);
    },
    playAt: (pos) => {
      wantPlay.current = true;
      setIndex(pos);
    },
    importFiles, importItems, saveTrackToCloud, saveFolderToCloud, shareTrack, saveTrackLocally, removeOfflineDownload, removeTrack,
    toggleFavorite: (id) =>
      updatePrefs((p) => ({ ...p, favorites: p.favorites.includes(id) ? p.favorites.filter((f) => f !== id) : [id, ...p.favorites] })),
    isFavorite: (id) => prefs.favorites.includes(id),
    createPlaylist: (name) => {
      const pl: Playlist = { id: `pl-${Date.now()}`, name: name.trim() || "Nova playlist", trackIds: [], createdAt: Date.now() };
      updatePrefs((p) => ({ ...p, playlists: [pl, ...p.playlists] }));
      return pl;
    },
    renamePlaylist: (id, name) =>
      updatePrefs((p) => ({ ...p, playlists: p.playlists.map((pl) => (pl.id === id ? { ...pl, name: name.trim() || pl.name } : pl)) })),
    deletePlaylist: (id) => updatePrefs((p) => ({ ...p, playlists: p.playlists.filter((pl) => pl.id !== id) })),
    addToPlaylist: (pid, tid) => {
      updatePrefs((p) => ({
        ...p,
        playlists: p.playlists.map((pl) => (pl.id === pid && !pl.trackIds.includes(tid) ? { ...pl, trackIds: [...pl.trackIds, tid] } : pl)),
      }));
      toast.success("Adicionada à playlist.");
    },
    removeFromPlaylist: (pid, tid) =>
      updatePrefs((p) => ({ ...p, playlists: p.playlists.map((pl) => (pl.id === pid ? { ...pl, trackIds: pl.trackIds.filter((x) => x !== tid) } : pl)) })),
    setTheme: (t) => updatePrefs((p) => ({ ...p, theme: t })),
    setPrivateMode: (enabled) => updatePrefs((p) => ({ ...p, privateMode: enabled })),
    clearRecent: () => updatePrefs((p) => ({ ...p, recent: [] })),
    clearUpcoming: () => setQueue((q) => q.slice(0, index + 1)),
    moveInQueue: (pos, dir) => {
      const r = moveItem(queue, index, pos, dir);
      setQueue(r.queue);
      setIndex(r.index);
    },
    applyRestoredLibrary,
  };

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
