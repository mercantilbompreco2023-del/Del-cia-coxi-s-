import aurora from "@/assets/demo/aurora.mp3.asset.json";
import pulso from "@/assets/demo/pulso.mp3.asset.json";
import mare from "@/assets/demo/mare.mp3.asset.json";
import sertanejoMomento from "@/assets/sertanejo/sertanejo-do-momento-original.mp3?url";
import estradaTerra from "@/assets/sertanejo/estrada-de-terra-original.mp3?url";
import violaAmanhecer from "@/assets/sertanejo/viola-do-amanhecer-original.mp3?url";
import type { CatalogProvider, Track } from "./types";

const LICENSE = "Demonstração original gerada para o Player Music — CC0 (domínio público)";

export const DEMO_TRACKS: Track[] = [
  { id: "demo-aurora", title: "Aurora Sintética", artist: "Demo Player Music", url: aurora.url, source: "demo", license: LICENSE },
  { id: "demo-pulso", title: "Pulso Noturno", artist: "Demo Player Music", url: pulso.url, source: "demo", license: LICENSE },
  { id: "demo-mare", title: "Maré Calma", artist: "Demo Player Music", url: mare.url, source: "demo", license: LICENSE },
];

/** Provedor atual: apenas faixas de demonstração. Um provedor licenciado pode implementar a mesma interface. */
export const demoCatalog: CatalogProvider = {
  id: "demo",
  name: "Faixas de demonstração",
  list: async () => DEMO_TRACKS,
};

const SERTANEJO_LICENSE = "Faixa sertaneja original gerada para o Player Music — uso privado e offline, sem copiar música ou artista famoso";

/** Sertanejo do Momento: originais embutidas no aplicativo, tocando offline. */
export const SERTANEJO_TRACKS: Track[] = [
  { id: "sertanejo-momento-original", title: "Sertanejo do Momento (Original)", artist: "Player Music Original", album: "Sertanejo do Momento", genre: "Sertanejo", duration: 65, sizeBytes: 1035010, url: sertanejoMomento, source: "demo", license: SERTANEJO_LICENSE },
  { id: "sertanejo-estrada-terra-original", title: "Estrada de Terra (Original)", artist: "Player Music Original", album: "Sertanejo do Momento", genre: "Sertanejo", duration: 71, sizeBytes: 1130300, url: estradaTerra, source: "demo", license: SERTANEJO_LICENSE },
  { id: "sertanejo-viola-amanhecer-original", title: "Viola do Amanhecer (Original)", artist: "Player Music Original", album: "Sertanejo do Momento", genre: "Sertanejo", duration: 60, sizeBytes: 954759, url: violaAmanhecer, source: "demo", license: SERTANEJO_LICENSE },
];
