// Delicia Coxi's - WhatsApp Cloud API webhook (Fase 2B)
// Recebe mensagens, valida a assinatura da Meta, registra sem duplicar e
// responde o cliente com IA (Gemini) usando os dados reais do banco.
//
// Regras anti-irritacao (ordem do dono):
// - So responde mensagem de texto de cliente; contato pessoal nunca.
// - Nada de texto fixo repetido: a IA le a pergunta e responde aquilo.
// - Fluxo do dono (2026-12-12): saudacao por horario + nome, em seguida
//   "Confira nosso cardapio" com cardapio/combos/precos/link, depois
//   pergunta quais salgados ou combo (qual e quais salgados), endereco,
//   pagamento Pix/dinheiro (troco), resumo e montando/separar. Uma
//   pergunta por vez, sem repetir. So com a loja aberta; fechada, so o
//   aviso de fechada, sem cardapio nem pergunta.
// - Entende audio e foto (comprovante Pix) do cliente via Gemini.
// - REGRA DO DONO (2026-12-11 23:58): no WhatsApp ela NUNCA manda audio
//   sozinha, so quando ele mandar no chat. Entende audio, responde texto;
//   dono pode comandar por audio (transcrito), resposta sempre em texto.
// - Sabe o status do pedido do cliente (consulta pelo numero dele).
// - Reclamacao, agendamento ou duvida que nao sabe: avisa o dono no
//   WhatsApp pessoal dele. Localizacao do cliente tambem vai pra ele.
// - Se a IA falhar ou nao souber, fica em silencio e o dono responde.
// - Teto de respostas por cliente por hora.
// - Pedido continua pelo link (cai no painel confirmado); a IA nao monta
//   pedido pelo chat nem promete taxa de entrega fixa.
// - Comando pelo proprio numero da loja (2026-12-12): mensagens que o dono
//   envia pelo aplicativo WhatsApp Business chegam pelo campo de
//   coexistencia smb_message_echoes. So vira comando se comecar com
//   "Robozinho", "Coxi's"/"Coxis" ou "Delicia"; conversa normal dele
//   com cliente e ignorada por completo (nem registrada). A confirmacao
//   vai pro numero pessoal dele, nunca pra conversa onde ele digitou.
//   Mensagem enviada pela API nao e echo do aplicativo e as
//   confirmacoes nao comecam com esses prefixos, entao nao ha loop.

import { createClient } from "npm:@supabase/supabase-js@2";

const VERIFY_TOKEN = Deno.env.get("WHATSAPP_VERIFY_TOKEN") ?? "";
const META_APP_SECRET = Deno.env.get("META_APP_SECRET") ?? "";
const WA_ACCESS_TOKEN = Deno.env.get("WHATSAPP_ACCESS_TOKEN") ?? "";
const WA_PHONE_NUMBER_ID = Deno.env.get("WHATSAPP_PHONE_NUMBER_ID") ?? "";
const GRAPH_VERSION = Deno.env.get("META_GRAPH_VERSION") ?? "v27.0";
const GEMINI_API_KEY = Deno.env.get("GEMINI_API_KEY") ?? "";
// IA UNICA: modelo mais inteligente disponivel SEM custo extra
// (free tier, sem billing): Gemini 4 Hydrogen. Se a cota gratuita
// acabar/indisponivel, cai pros proximos gratuitos (3.8 Flash ->
// 3.5 Flash-Lite). Nunca modelo pago, nunca outra IA.
const GEMINI_MODELOS = [
  "gemini-4-hydrogen",
  "gemini-3.8-flash",
  "gemini-3.5-flash-lite",
  Deno.env.get("GEMINI_MODEL") ?? "",
].filter((m, i, a) => m && a.indexOf(m) === i);
const GEMINI_MODEL = GEMINI_MODELOS[0];
async function geminiFetch(acao: string, init: RequestInit): Promise<Response> {
  let ultimo: Response | null = null;
  for (const modelo of GEMINI_MODELOS) {
    const r = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${modelo}:${acao}` +
        (acao === "streamGenerateContent" ? "?alt=sse" : ""),
      init,
    );
    if (r.ok) return r;
    ultimo = r;
    if (![400, 403, 404, 429, 500, 502, 503].includes(r.status)) return r;
    try { await r.body?.cancel(); } catch { /* segue pro reserva gratuito */ }
  }
  return ultimo as Response;
}
// TTS do robozinho: mesma chave Gemini, modelo de voz (PCM 24kHz -> MP3).
const GEMINI_TTS_MODEL = Deno.env.get("GEMINI_TTS_MODEL") ??
  "gemini-2.5-flash-preview-tts";
const GEMINI_TTS_VOICE = Deno.env.get("GEMINI_TTS_VOICE") ?? "Kore";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

// Numero pessoal do dono: pode testar a atendente escrevendo pra loja.
const OWNER_NUMBER = "559591687494";
const COZINHA_NUMBER = "559584263828"; // Lucimara
const PIX_LOJA = "adevaldomarques90@gmail.com";
// Numero da loja (remetente dos echoes do aplicativo). O WhatsApp pode
// mandar sem o 9: 55 95 8412-2885.
const STORE_NUMBER = "559584122885";
const MAX_REPLIES_PER_HOUR = 15;
// Controle de conversas em tempo real (2026-12-13): mensagens rapidas do
// mesmo cliente sao agrupadas numa resposta so. Intervalo configuravel
// por secret AGRUPAR_MS (padrao 4s; 0 desliga o agrupamento).
const AGRUPAR_MS = Math.max(0, Math.min(15000,
  Number(Deno.env.get("AGRUPAR_MS") ?? "4000") || 0));
// Decisao pura do agrupamento (testavel sem cliente): esta mensagem cede
// a vez se chegou outra mais nova do mesmo cliente ainda nao processada.
export function deveAgrupar(
  minhaRecebidaEm: string,
  outras: { recebido_em: string; processado_em?: string | null; erro?: string | null }[],
): boolean {
  const minha = Date.parse(minhaRecebidaEm);
  return outras.some((o) =>
    Date.parse(o.recebido_em) > minha && !o.processado_em &&
    !(o.erro ?? "").startsWith("skip:")
  );
}
const LINK_PEDIDO = "https://delicia-coxis-loja.pages.dev";

// Cardapio ditado pelo dono (mesmo texto que ele manda hoje).
const MENU_TEXT = "Confira nosso cardápio\n\n*SALGADOS — R$ 6,00 cada*\n\nCoxinha de Frango\n\nRisole Queijo e Presunto\n\nEnroladinho de Salsicha\n\nApolo\n\nSalgado de Carne\n\n\n*COMBOS COM PEPSI 1L*\n\nCombo 01 — 4 salgados + Pepsi 1L — R$ 34,00\n\nCombo 02 — 5 salgados + Pepsi 1L — R$ 40,00\n\nCombo 03 — 6 salgados + Pepsi 1L — R$ 45,00\n\nCombo 04 — 7 salgados + Pepsi 1L — R$ 56,00\n\nCombo 05 — 8 salgados + Pepsi 1L — R$ 65,00\n\n*COMBOS COM BARÉ 1L*\n\nCombo 06 — 4 salgados + Baré 1L — R$ 32,00\n\nCombo 07 — 5 salgados + Baré 1L — R$ 38,00\n\nCombo 08 — 6 salgados + Baré 1L — R$ 43,00\n\nCombo 09 — 7 salgados + Baré 1L — R$ 48,00\n\nCombo 10 — 8 salgados + Baré 1L — R$ 53,00\n\nCombo 11 — 10 salgados + Baré 1L — R$ 63,00\n\n\n\n\nFAÇA SEU PEDIDO PELO LINK ABAIXO:\nhttps://delicia-coxis-loja.pages.dev/";

// Cardapio do fluxo de atendimento (regra do dono 2026-12-12): salgados,
// combos e precos, com o link uma vez so. Vai logo depois da saudacao,
// com "Confira nosso cardapio:" na frente.
const CARDAPIO_FLUXO = "Confira nosso cardápio\n\n*SALGADOS — R$ 6,00 cada*\n\nCoxinha de Frango\n\nRisole Queijo e Presunto\n\nEnroladinho de Salsicha\n\nApolo\n\nSalgado de Carne\n\n\n*COMBOS COM PEPSI 1L*\n\nCombo 01 — 4 salgados + Pepsi 1L — R$ 34,00\n\nCombo 02 — 5 salgados + Pepsi 1L — R$ 40,00\n\nCombo 03 — 6 salgados + Pepsi 1L — R$ 45,00\n\nCombo 04 — 7 salgados + Pepsi 1L — R$ 56,00\n\nCombo 05 — 8 salgados + Pepsi 1L — R$ 65,00\n\n*COMBOS COM BARÉ 1L*\n\nCombo 06 — 4 salgados + Baré 1L — R$ 32,00\n\nCombo 07 — 5 salgados + Baré 1L — R$ 38,00\n\nCombo 08 — 6 salgados + Baré 1L — R$ 43,00\n\nCombo 09 — 7 salgados + Baré 1L — R$ 48,00\n\nCombo 10 — 8 salgados + Baré 1L — R$ 53,00\n\nCombo 11 — 10 salgados + Baré 1L — R$ 63,00\n\n\n\n\nFAÇA SEU PEDIDO PELO LINK ABAIXO:\nhttps://delicia-coxis-loja.pages.dev/";

// Pergunta logo depois do cardapio, no fluxo do dono.
const PERGUNTA_PEDIDO =
  "Quais salgados você vai querer, ou vai ser combo? Se for combo, me fala qual combo e quais salgados vão nele 😊";

// Cardapio completo SEMPRE em duas mensagens (correcao 2026-12-14: a IA
// reproduzia o cardapio e cortava no Combo 06, sem Combo 07-11 e sem link).
// Parte 1: salgados + combos Pepsi. Parte 2: combos Bare + link.
const _corteCardapio = CARDAPIO_FLUXO.indexOf("*COMBOS COM BARÉ 1L*");
const CARDAPIO_PARTE_1 = CARDAPIO_FLUXO.slice(0, _corteCardapio).trim();
const CARDAPIO_PARTE_2 = CARDAPIO_FLUXO.slice(_corteCardapio).trim();

function pareceCardapio(texto: string): boolean {
  return /Confira nosso card[aá]pio|\*SALGADOS — R\$ 6,00|Combo 01 — 4 salgados/.test(texto);
}
function cardapioCompletoNoTexto(texto: string): boolean {
  return texto.includes("Combo 11 — 10 salgados") &&
    texto.includes("https://delicia-coxis-loja.pages.dev/");
}

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-hub-signature-256",
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function validMetaSignature(
  rawBody: string,
  signatureHeader: string | null,
): Promise<boolean> {
  if (!META_APP_SECRET || !signatureHeader?.startsWith("sha256=")) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(META_APP_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody)),
  );
  const expected = `sha256=${bytesToHex(signature)}`;
  if (expected.length !== signatureHeader.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ signatureHeader.charCodeAt(i);
  }
  return diff === 0;
}

const supabase = SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY
  ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  : null;

async function graphPost(body: unknown) {
  const url =
    `https://graph.facebook.com/${GRAPH_VERSION}/${WA_PHONE_NUMBER_ID}/messages`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${WA_ACCESS_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`Meta Graph API ${response.status}: ${JSON.stringify(result)}`);
  }
  return result;
}

async function sendWhatsAppText(to: string, body: string) {
  if (!WA_ACCESS_TOKEN || !WA_PHONE_NUMBER_ID) {
    throw new Error("Credenciais do WhatsApp nao configuradas.");
  }
  return graphPost({
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to,
    type: "text",
    text: { preview_url: true, body },
  });
}

// Aviso de fim de semana (dono 2026-12-13, formato aprovado): primeiro
// o texto com "🤖 Mensagem automática" embaixo, depois a figurinha do
// robozinho. Se a figurinha falhar, o texto ja saiu igual.
const FIGURINHA_ROBOZINHO =
  "https://delicia-coxis-loja.pages.dev/figurinha-robozinho.webp";
async function sendWhatsAppSticker(to: string, link: string) {
  if (!WA_ACCESS_TOKEN || !WA_PHONE_NUMBER_ID) {
    throw new Error("Credenciais do WhatsApp nao configuradas.");
  }
  return graphPost({
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to,
    type: "sticker",
    sticker: { link },
  });
}
async function enviarAvisoFechada(to: string, aviso: string, _tipo: string) {
  // Somente o texto aprovado pelo dono, sem figurinha junto.
  await sendWhatsAppText(to, aviso);
}

async function markRead(messageId: string) {
  try {
    await graphPost({
      messaging_product: "whatsapp",
      status: "read",
      message_id: messageId,
    });
  } catch (_) {
    // Recibo de leitura e opcional; nunca trava a resposta.
  }
}

// Botoes de sugestao da primeira saudacao do dia (maximo 3 no WhatsApp).
const SUGGESTION_BUTTONS = [
  { id: "sug_cardapio", title: "Ver cardápio" },
  { id: "sug_precos", title: "Preços e combos" },
  { id: "sug_pedido", title: "Fazer pedido" },
];

// Toque num botao vira a pergunta correspondente pra IA responder.
const BUTTON_QUESTIONS: Record<string, string> = {
  sug_cardapio: "Manda o cardápio",
  sug_precos: "Quais os preços dos salgados e dos combos?",
  sug_pedido: "Quero fazer um pedido",
};

async function sendWhatsAppButtons(to: string, body: string) {
  if (!WA_ACCESS_TOKEN || !WA_PHONE_NUMBER_ID) {
    throw new Error("Credenciais do WhatsApp nao configuradas.");
  }
  return graphPost({
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to,
    type: "interactive",
    interactive: {
      type: "button",
      body: { text: body },
      action: {
        buttons: SUGGESTION_BUTTONS.map((b) => ({
          type: "reply",
          reply: { id: b.id, title: b.title },
        })),
      },
    },
  });
}


// ===== Robozinho em audio (cliente mandou audio -> responde falado) =====
// Texto que vai ser falado: sem link soletrado, sem markdown/emoji, curto.
function textoParaFalar(text: string): string {
  let t = String(text ?? "")
    .replace(/https?:\/\/\S+/gi, "o link que mandei em texto aqui na conversa")
    .replace(/delicia-coxis-loja\.pages\.dev/gi, "o link que mandei em texto aqui na conversa")
    .replace(/adevaldomarques90@gmail\.com/gi, "a chave Pix que mandei em texto aqui na conversa")
    .replace(/[*_#>`~]/g, "")
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  if (t.length > 700) t = t.slice(0, 700).replace(/\s+\S*$/, "") + ".";
  return t;
}

// Link, cardapio, resumo/confirmacao e Pix precisam ficar em texto tambem.
function precisaTextoJunto(text: string): boolean {
  const t = String(text ?? "");
  return /https?:\/\/|pages\.dev|card[aá]pio|pedido #\d+|confirmado|pix|adevaldomarques90|total.*R\$|confirma o pedido/i
    .test(t);
}

function base64ParaBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Gemini TTS devolve PCM 16-bit 24kHz mono; WhatsApp aceita MP3 (audio/mpeg).
// lamejs (JS puro, fork ESM @breezystack) codifica o MP3 dentro da Edge Function, sem ffmpeg.
async function pcmParaMp3(pcm: Uint8Array): Promise<Uint8Array> {
  const lame: any = await import("npm:@breezystack/lamejs@1.2.7");
  const Mp3Encoder = lame.Mp3Encoder ?? lame.default?.Mp3Encoder;
  if (!Mp3Encoder) throw new Error("lamejs sem Mp3Encoder");
  const samples = new Int16Array(
    pcm.buffer,
    pcm.byteOffset,
    Math.floor(pcm.byteLength / 2),
  );
  const encoder = new Mp3Encoder(1, 24000, 64);
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < samples.length; i += 1152) {
    const data = encoder.encodeBuffer(samples.subarray(i, i + 1152));
    if (data.length) chunks.push(new Uint8Array(data));
  }
  const end = encoder.flush();
  if (end.length) chunks.push(new Uint8Array(end));
  const total = chunks.reduce((a, c) => a + c.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

async function gerarAudioTTS(texto: string): Promise<Uint8Array> {
  if (!GEMINI_API_KEY) throw new Error("GEMINI_API_KEY nao configurada.");
  const falado = textoParaFalar(texto);
  if (!falado) throw new Error("Nada pra falar.");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25000);
  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_TTS_MODEL}:generateContent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": GEMINI_API_KEY,
        },
        signal: ctrl.signal,
        body: JSON.stringify({
          contents: [{
            parts: [{
              text:
                `Fale em portugues brasileiro, voz feminina simpatica de atendente, ritmo natural: ${falado}`,
            }],
          }],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: GEMINI_TTS_VOICE },
              },
            },
          },
        }),
      },
    );
    const result: any = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(
        `Gemini TTS ${response.status}: ${JSON.stringify(result).slice(0, 200)}`,
      );
    }
    const parts = result?.candidates?.[0]?.content?.parts ?? [];
    const inline = parts.find((p: any) => p.inlineData?.data)?.inlineData;
    if (!inline?.data) throw new Error("Gemini TTS sem audio na resposta.");
    return await pcmParaMp3(base64ParaBytes(String(inline.data)));
  } finally {
    clearTimeout(timer);
  }
}

async function uploadWhatsAppMedia(
  bytes: Uint8Array,
  mime: string,
  filename: string,
): Promise<string> {
  const form = new FormData();
  form.append("messaging_product", "whatsapp");
  form.append("type", mime);
  form.append("file", new Blob([bytes.buffer as ArrayBuffer], { type: mime }), filename);
  const response = await fetch(
    `https://graph.facebook.com/${GRAPH_VERSION}/${WA_PHONE_NUMBER_ID}/media`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${WA_ACCESS_TOKEN}` },
      body: form,
    },
  );
  const result: any = await response.json().catch(() => ({}));
  if (!response.ok || !result.id) {
    throw new Error(
      `Upload de midia ${response.status}: ${JSON.stringify(result).slice(0, 200)}`,
    );
  }
  return String(result.id);
}

// Manda a resposta falada. Retorna false em qualquer falha (quem chama
// manda o texto de reserva, como hoje). MP3 vai como mensagem de audio;
// nota de voz (bolha com foto) exigiria OGG/Opus, que a funcao nao codifica.
async function enviarRespostaAudio(to: string, texto: string): Promise<boolean> {
  try {
    const mp3 = await gerarAudioTTS(texto);
    if (!mp3.length || mp3.length > 16 * 1024 * 1024) return false;
    const mediaId = await uploadWhatsAppMedia(mp3, "audio/mpeg", "robozinho.mp3");
    await graphPost({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      type: "audio",
      audio: { id: mediaId },
    });
    return true;
  } catch (e) {
    console.error("Resposta em audio falhou (segue em texto):", e);
    return false;
  }
}

// Cliente mandou audio: responde falado; texto junto so quando tem link,
// cardapio, resumo/confirmacao ou Pix. Falha no audio = texto como hoje.
// Manda o cardapio aprovado inteiro, em duas mensagens, com o link no fim
// da segunda. Prefixo curto (saudacao) vai colado na parte 1, sem repetir.
async function enviarCardapioCompleto(
  to: string,
  prefixo = "",
  comPergunta = false,
): Promise<void> {
  const p1 = prefixo.trim()
    ? `${prefixo.trim()}\n\n${CARDAPIO_PARTE_1}`
    : CARDAPIO_PARTE_1;
  await sendWhatsAppText(to, p1);
  await sendWhatsAppText(to, CARDAPIO_PARTE_2);
  if (comPergunta) await sendWhatsAppText(to, PERGUNTA_PEDIDO);
}

async function responderCliente(
  to: string,
  texto: string,
  _veioAudio: boolean,
): Promise<boolean> {
  // Regra do dono: nunca mandar audio sozinha no WhatsApp.
  // Trava do cardapio: se a IA tentou mandar o cardapio (inteiro ou
  // cortado), quem manda e o texto aprovado, em duas mensagens com link.
  if (pareceCardapio(texto)) {
    const idx = texto.search(/Confira nosso card[aá]pio/);
    const prefixo = idx > 0 ? texto.slice(0, idx).trim() : "";
    const comPergunta = !/Quais salgados voc[eê] vai querer/.test(texto);
    await enviarCardapioCompleto(to, prefixo.length <= 120 ? prefixo : "", comPergunta);
    return false;
  }
  await sendWhatsAppText(to, texto);
  return false;
}

// Dono mandou comando por audio: texto (pra conferir numeros) + falado.
async function responderDonoAudio(to: string, texto: string): Promise<boolean> {
  // Regra do dono: resposta sempre em texto, sem audio automatico.
  await sendWhatsAppText(to, texto);
  return false;
}

// Transcreve o audio do dono pra reconhecer comando (estoque, fechamento,
// encomenda, fechar/abrir). Sem transcricao, o fluxo normal da IA assume.
async function transcreverAudio(
  media: { base64: string; mime: string },
): Promise<string> {
  if (!GEMINI_API_KEY) return "";
  try {
    const response = await geminiFetch("generateContent", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": GEMINI_API_KEY,
        },
        body: JSON.stringify({
          contents: [{
            role: "user",
            parts: [
              { inlineData: { mimeType: media.mime, data: media.base64 } },
              {
                text:
                  "Transcreva este audio em portugues, somente o que foi dito, sem comentarios. Se nao der pra entender, responda vazio.",
              },
            ],
          }],
          generationConfig: { maxOutputTokens: 300 },
        }),
      },
    );
    const result: any = await response.json().catch(() => ({}));
    if (!response.ok) return "";
    const parts = result?.candidates?.[0]?.content?.parts ?? [];
    return parts.map((p: any) => String(p.text ?? "")).join("").trim()
      .slice(0, 500);
  } catch (_) {
    return "";
  }
}

// Saudacao curta ou pedido de menu: mostra os botoes de sugestao.
function isGreeting(text: string): boolean {
  const t = text.toLowerCase().normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
  if (!t || t.length > 40) return false;
  const greetings = [
    "oi", "ola", "opa", "eai", "e ai", "hey", "hello", "menu", "opcoes",
    "ajuda", "bom dia", "boa tarde", "boa noite", "oi tudo bem",
    "ola tudo bem", "tudo bem", "oi boa tarde", "oi boa noite",
    "oi bom dia", "ola boa tarde", "ola boa noite", "ola bom dia",
  ];
  return greetings.includes(t);
}

// Baixa a midia (audio/foto) que o cliente mandou, pra IA entender.
async function downloadMedia(
  mediaId: string,
): Promise<{ base64: string; mime: string } | null> {
  try {
    const metaRes = await fetch(
      `https://graph.facebook.com/${GRAPH_VERSION}/${mediaId}`,
      { headers: { Authorization: `Bearer ${WA_ACCESS_TOKEN}` } },
    );
    if (!metaRes.ok) return null;
    const meta: any = await metaRes.json();
    if (!meta.url) return null;
    const fileRes = await fetch(meta.url, {
      headers: { Authorization: `Bearer ${WA_ACCESS_TOKEN}` },
    });
    if (!fileRes.ok) return null;
    const buf = new Uint8Array(await fileRes.arrayBuffer());
    if (buf.length > 6 * 1024 * 1024) return null;
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < buf.length; i += chunk) {
      bin += String.fromCharCode(...buf.subarray(i, i + chunk));
    }
    return {
      base64: btoa(bin),
      mime: String(meta.mime_type ?? "application/octet-stream"),
    };
  } catch (_) {
    return null;
  }
}

// Botao pra cliente mandar a localizacao (ajuda na entrega).
async function sendLocationRequest(to: string) {
  return graphPost({
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to,
    type: "interactive",
    interactive: {
      type: "location_request_message",
      body: {
        text: "Se puder, manda sua localização pra facilitar a entrega 📍",
      },
      action: { name: "send_location" },
    },
  });
}


// Comprovante Pix: IA le o valor, da baixa automatica no pedido pendente
// mais antigo do cliente e avisa o dono. Ordem do dono 2026-12-12.
async function processarComprovantePix(
  phone: string,
  mediaId: string,
): Promise<boolean> {
  if (!GEMINI_API_KEY || !mediaId) return false;
  const media = await downloadMedia(mediaId);
  if (!media) return false;
  try {
    const response = await geminiFetch("generateContent", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": GEMINI_API_KEY,
        },
        body: JSON.stringify({
          contents: [{
            role: "user",
            parts: [
              { inlineData: { mimeType: media.mime, data: media.base64 } },
              {
                text:
                  'Esta imagem e um comprovante de Pix/pagamento? Responda SOMENTE JSON: {"comprovante":true,"valor":100.00} com o valor pago em reais, ou {"comprovante":false,"valor":0} se nao for comprovante ou nao der pra ler o valor.',
              },
            ],
          }],
          generationConfig: { maxOutputTokens: 100 },
        }),
      },
    );
    const result: any = await response.json().catch(() => ({}));
    if (!response.ok) return false;
    const txt = (result?.candidates?.[0]?.content?.parts ?? [])
      .map((x: any) => String(x.text ?? "")).join("");
    const mJson = txt.match(/\{[^}]*\}/);
    if (!mJson) return false;
    const dados = JSON.parse(mJson[0]);
    const valor = Number(dados.valor || 0);
    if (!dados.comprovante || !(valor > 0)) return false;
    const { data: pendentes } = await supabase.from("pedidos")
      .select("id,numero,cliente_id,cliente_nome,total,valor_pago,tipo,status")
      .eq("telefone", phone)
      .order("numero", { ascending: true })
      .limit(50);
    const abertos = (pendentes ?? []).filter((x: any) =>
      Number(x.valor_pago || 0) < Number(x.total || 0)
    );
    if (!abertos.length) {
      await alertOwner(
        `📸 Comprovante Pix de ${phone}: R$ ${valor.toFixed(2).replace(".", ",")} — nao achei pedido pendente desse numero. Confere ai, chefe.`,
      );
      return true;
    }
    let restante = valor;
    const baixas: string[] = [];
    for (const ped of abertos) {
      if (restante <= 0) break;
      const falta = Number(ped.total) - Number(ped.valor_pago || 0);
      const aplicar = Math.min(restante, falta);
      const { data: pagRecente } = await supabase.from("pagamentos")
        .select("id,valor,created_at").eq("pedido_id", ped.id)
        .eq("forma", "pix").gte("created_at", new Date(Date.now() - 10 * 60 * 1000).toISOString())
        .limit(5);
      if ((pagRecente ?? []).some((x: any) => Math.abs(Number(x.valor) - aplicar) < 0.01)) {
        restante -= aplicar;
        continue;
      }
      await supabase.from("pagamentos").insert({
        pedido_id: ped.id,
        cliente_id: ped.cliente_id,
        valor: aplicar,
        forma: "pix",
        tipo: "recebimento",
        observacao: "Baixa automatica comprovante Pix WhatsApp",
      });
      const novoPago = Number(ped.valor_pago || 0) + aplicar;
      await supabase.from("pedidos").update({
        valor_pago: novoPago,
        status: novoPago >= Number(ped.total) && ped.status === "aguardando" ? "confirmado" : undefined,
      }).eq("id", ped.id);
      baixas.push(
        `#${ped.numero} R$ ${aplicar.toFixed(2).replace(".", ",")}${
          novoPago >= Number(ped.total) ? " quitado" : " parcial"
        }`,
      );
      restante -= aplicar;
    }
    await alertOwner(
      `✅ Pix recebido e baixa automatica: ${abertos[0].cliente_nome || phone} — ${
        baixas.join(", ")
      }. Aplicativo atualizado sozinho.`,
    );
    return true;
  } catch (e) {
    console.error("Comprovante Pix falhou:", e);
    return false;
  }
}

// Aviso pro dono no WhatsApp pessoal dele.
async function alertOwner(text: string) {
  try {
    await sendWhatsAppText(OWNER_NUMBER, text);
  } catch (e) {
    console.error("Alerta ao dono falhou:", e);
  }
}

async function alertedRecently(phone: string): Promise<boolean> {
  if (!supabase) return false;
  const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const { count } = await supabase
    .from("whatsapp_eventos")
    .select("id", { count: "exact", head: true })
    .eq("telefone", phone)
    .gte("recebido_em", since)
    .eq("erro", "alerta_dono");
  return (count ?? 0) > 0;
}

// Hora local da loja: America/Manaus = UTC-4, sem horario de verao.
function lojaNow(): { diaSemana: number; minutos: number; texto: string } {
  const shifted = new Date(Date.now() - 4 * 60 * 60 * 1000);
  const diaSemana = shifted.getUTCDay(); // 0=domingo ... 6=sabado
  const h = shifted.getUTCHours();
  const m = shifted.getUTCMinutes();
  const dias = [
    "domingo",
    "segunda-feira",
    "terca-feira",
    "quarta-feira",
    "quinta-feira",
    "sexta-feira",
    "sabado",
  ];
  const texto = `${dias[diaSemana]}, ${String(h).padStart(2, "0")}:${
    String(m).padStart(2, "0")
  }`;
  return { diaSemana, minutos: h * 60 + m, texto };
}

// Saudacao por horario (regra do dono 2026-12-12): "Boa tarde, fulano!".
// Horario de Manaus: 05:00-11:59 bom dia, 12:00-17:59 boa tarde,
// 18:00-04:59 boa noite. Sem nome, so a saudacao.
export function saudacaoPorHorario(minutos: number, primeiroNome = ""): string {
  const base = minutos >= 5 * 60 && minutos < 12 * 60
    ? "Bom dia"
    : minutos >= 12 * 60 && minutos < 18 * 60
    ? "Boa tarde"
    : "Boa noite";
  return primeiroNome ? `${base}, ${primeiroNome}!` : `${base}!`;
}

// Identificacao de horario (regra do dono 2026-12-12): os dias e as
// horas vem da configuracao do APLICATIVO no banco
// (delivery_funcionamento: dias, hora_abertura, hora_fechamento), a
// mesma fonte que o cardapio le via delivery_funcionamento_publico.
// Se a leitura falhar ou vier invalida, fallback seg-sex 14:40-17:00.
// Sabado/domingo nunca abrem (o aplicativo tambem filtra 1-5).
export type Funcionamento = {
  dias: number[];
  abreMin: number;
  fechaMin: number;
  abreTxt: string;
  fechaTxt: string;
};
export const FUNCIONAMENTO_PADRAO: Funcionamento = {
  dias: [1, 2, 3, 4, 5],
  abreMin: 14 * 60 + 40,
  fechaMin: 17 * 60,
  abreTxt: "14:40",
  fechaTxt: "17:00",
};
function horaParaMinutos(v: unknown): { min: number; txt: string } | null {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(v ?? "").trim());
  if (!m) return null;
  const h = Number(m[1]), min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return { min: h * 60 + min, txt: `${String(h).padStart(2, "0")}:${m[2]}` };
}
export function normalizarFuncionamento(row: any): Funcionamento {
  const dias = Array.isArray(row?.dias)
    ? [...new Set(row.dias.map(Number).filter((d: number) => d >= 1 && d <= 5))]
      .sort()
    : [];
  const abre = horaParaMinutos(row?.hora_abertura);
  const fecha = horaParaMinutos(row?.hora_fechamento);
  if (!dias.length || !abre || !fecha || fecha.min <= abre.min) {
    return FUNCIONAMENTO_PADRAO;
  }
  return {
    dias,
    abreMin: abre.min,
    fechaMin: fecha.min,
    abreTxt: abre.txt,
    fechaTxt: fecha.txt,
  };
}
const NOMES_DIA = [
  "domingo",
  "segunda-feira",
  "terça-feira",
  "quarta-feira",
  "quinta-feira",
  "sexta-feira",
  "sábado",
];
// Proximo dia de funcionamento depois de `diaSemana` (1=amanha...).
function proximoDiaAberto(
  diaSemana: number,
  func: Funcionamento,
): { rotulo: string; dia: number } {
  for (let i = 1; i <= 7; i++) {
    const d = (diaSemana + i) % 7;
    if (func.dias.includes(d)) {
      return { rotulo: i === 1 ? "amanhã" : `na ${NOMES_DIA[d]}`, dia: d };
    }
  }
  return { rotulo: "na segunda-feira", dia: 1 };
}
export function estadoHorarioLoja(
  agora: { diaSemana: number; minutos: number },
  primeiroNome = "",
  donoFechouHoje = false,
  func: Funcionamento = FUNCIONAMENTO_PADRAO,
): { aberta: boolean; tipo: string; aviso: string } {
  const oi = primeiroNome ? `Oi, ${primeiroNome}!` : "Oi!";
  const ola = primeiroNome ? `Olá, ${primeiroNome}!` : "Olá!";
  const volta = proximoDiaAberto(agora.diaSemana, func);
  const voltaTxt = volta.dia === 1 && volta.rotulo !== "amanhã"
    ? "na segunda"
    : `${volta.rotulo} às ${func.abreTxt}`;
  if (agora.diaSemana === 0 || agora.diaSemana === 6) {
    return {
      aberta: false,
      tipo: "fim_de_semana",
      aviso:
        `🔴 AVISO IMPORTANTE — DELÍCIA COXI'S 🔴\n\n💛 ${ola} Tudo bem?\n\n📢 HOJE NÃO TEREMOS ATENDIMENTO!\n\n🗓️ RETORNAMOS NA SEGUNDA-FEIRA!`,
    };
  }
  if (donoFechouHoje || !func.dias.includes(agora.diaSemana)) {
    return {
      aberta: false,
      tipo: donoFechouHoje ? "dono_fechou_hoje" : "dia_fechado",
      aviso: `${oi} Hoje não estamos funcionando. Voltamos ${voltaTxt}!`,
    };
  }
  if (agora.minutos < func.abreMin) {
    return {
      aberta: false,
      tipo: "antes_de_abrir",
      aviso: `${oi} Ainda não abrimos. Abrimos hoje às ${func.abreTxt}!`,
    };
  }
  if (agora.minutos >= func.fechaMin) {
    return {
      aberta: false,
      tipo: "depois_de_fechar",
      aviso: `${oi} Já fechamos hoje. Voltamos ${voltaTxt}!`,
    };
  }
  return { aberta: true, tipo: "aberta", aviso: "" };
}
export function textoHorario(func: Funcionamento): string {
  const nomes = func.dias.map((d) => NOMES_DIA[d]);
  const diasTxt = func.dias.join() === "1,2,3,4,5"
    ? "segunda a sexta"
    : nomes.join(", ");
  return `${diasTxt}, das ${func.abreTxt} as ${func.fechaTxt}; sabado e domingo fechado`;
}

function brl(v: number): string {
  return `R$ ${Number(v).toFixed(2).replace(".", ",")}`;
}

// Pedidos recentes deste numero, pra responder "cade meu pedido?".
async function pedidosCliente(phone: string): Promise<string> {
  if (!supabase) return "Nenhum pedido encontrado neste numero.";
  const sem55 = phone.startsWith("55") ? phone.slice(2) : phone;
  const ult8 = phone.slice(-8);
  const { data } = await supabase
    .from("pedidos")
    .select("id, numero, status, total, valor_pago, forma_pagamento, created_at")
    .or(`telefone.eq.${phone},telefone.eq.${sem55},telefone.ilike.*${ult8}`)
    .order("created_at", { ascending: false })
    .limit(3);
  if (!data?.length) return "Nenhum pedido encontrado neste numero.";
  const statusTxt: Record<string, string> = {
    aguardando: "aguardando confirmacao",
    confirmado: "confirmado",
    producao: "em producao",
    pronto: "pronto",
    saiu_entrega: "saiu pra entrega",
    entregue: "entregue",
    cancelado: "cancelado",
  };
  const linhas: string[] = [];
  for (const p of data) {
    const d = new Date(new Date(p.created_at).getTime() - 4 * 3600 * 1000);
    const quando = `${String(d.getUTCDate()).padStart(2, "0")}/${
      String(d.getUTCMonth() + 1).padStart(2, "0")
    } ${String(d.getUTCHours()).padStart(2, "0")}:${
      String(d.getUTCMinutes()).padStart(2, "0")
    }`;
    linhas.push(
      `- Pedido #${p.numero} (${quando}): ${
        statusTxt[p.status] ?? p.status
      }, total ${brl(Number(p.total))}, pago ${brl(Number(p.valor_pago))} (${p.forma_pagamento}).`,
    );
  }
  const { data: itens } = await supabase
    .from("pedido_itens")
    .select("nome, quantidade")
    .eq("pedido_id", data[0].id);
  if (itens?.length) {
    linhas.push(
      `Itens do pedido #${data[0].numero}: ` +
        itens.map((i: any) => `${i.quantidade}x ${i.nome}`).join(", ") + ".",
    );
  }
  return linhas.join("\n");
}

// Comando do dono pelo WhatsApp pessoal: "hoje nao vamos abrir" fecha o
// dia; "vamos abrir" reabre. Vale so pro dia do comando: no dia seguinte
// volta ao horario normal sozinho, pra loja nao ficar fechada esquecida.
function dataLocalLoja(d: Date): string {
  const s = new Date(d.getTime() - 4 * 60 * 60 * 1000);
  return `${s.getUTCFullYear()}-${s.getUTCMonth()}-${s.getUTCDate()}`;
}

async function comandoDonoHoje(): Promise<"fechada" | "aberta" | "expirado" | null> {
  if (!supabase) return null;
  const { data } = await supabase
    .from("whatsapp_eventos")
    .select("erro, recebido_em")
    .eq("telefone", OWNER_NUMBER)
    .in("erro", ["dono_fechou", "dono_abriu"])
    .order("recebido_em", { ascending: false })
    .limit(1);
  const ultimo = data?.[0];
  if (!ultimo) return null;
  if (dataLocalLoja(new Date(ultimo.recebido_em)) !== dataLocalLoja(new Date())) {
    // Comando de outro dia: volta ao padrao (horario normal).
    await supabase.from("configuracoes")
      .update({ loja_aberta: true, loja_abertura_manual: false })
      .eq("id", 1);
    return "expirado";
  }
  return ultimo.erro === "dono_fechou" ? "fechada" : "aberta";
}

async function donoFechouHojeAtual(): Promise<boolean> {
  if (!supabase) return false;
  const comando = await comandoDonoHoje();
  if (comando === "fechada") return true;
  if (comando === "aberta" || comando === "expirado") return false;
  const { data: cfg } = await supabase
    .from("configuracoes")
    .select("loja_aberta,loja_abertura_manual")
    .eq("id", 1)
    .maybeSingle();
  return cfg?.loja_aberta === false && !cfg?.loja_abertura_manual;
}

// Aviso de loja fechada SEM religar a atendente IA (dono 2026-12-19):
// sabado/domingo avisa 1x/dia somente quem mandar mensagem no WhatsApp,
// com o texto aprovado; idem no dia em que o dono fechou. Abertura
// manual de hoje (comando do dono ou botao Abrir no aplicativo hoje)
// cancela o aviso. Nada e enviado pra quem nao escreveu.
async function deveAvisarFechada(): Promise<boolean> {
  const { diaSemana } = lojaNow();
  const fimDeSemana = diaSemana === 0 || diaSemana === 6;
  if (!supabase) return fimDeSemana;
  const comando = await comandoDonoHoje();
  if (comando === "aberta") return false;
  if (comando === "fechada") return true;
  const { data: cfg } = await supabase
    .from("configuracoes")
    .select("loja_aberta,loja_abertura_manual,updated_at")
    .eq("id", 1)
    .maybeSingle();
  const abriuManualHoje = cfg?.loja_aberta === true &&
    cfg?.loja_abertura_manual === true && !!cfg?.updated_at &&
    dataLocalLoja(new Date(cfg.updated_at)) === dataLocalLoja(new Date());
  if (abriuManualHoje) return false;
  if (fimDeSemana) return true;
  if (comando === "expirado") return false;
  return cfg?.loja_aberta === false && !cfg?.loja_abertura_manual;
}

// Pausar/assumir atendimento (Prompt Mestre 2026-12-12): ia_ativa=false
// silencia a atendente pros clientes; comandos do dono continuam.
// Coluna ainda nao criada/erro de leitura = ativa (nao quebra o atendimento).
async function iaAtiva(): Promise<boolean> {
  if (!supabase) return true;
  const { data, error } = await supabase
    .from("configuracoes")
    .select("ia_ativa")
    .eq("id", 1)
    .maybeSingle();
  if (error || !data) return true;
  return data.ia_ativa !== false;
}

function comandoIa(text: string): "ligar" | "desligar" | null {
  const t = text.toLowerCase().normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "").trim();
  if (/^(liga|ligar|ativa|ativar|retoma|retomar)( a)? (ia|atendente|robozinho)/.test(t)) {
    return "ligar";
  }
  if (/^(desliga|desligar|pausa|pausar|para|parar)( a)? (ia|atendente|robozinho)/.test(t)) {
    return "desligar";
  }
  return null;
}

function comandoDono(text: string): "fechar" | "abrir" | null {
  const t = text.toLowerCase().normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "").trim();
  if (
    /nao (vamos|iremos) (abrir|funcionar)|hoje nao (vamos|iremos) funcionar|hoje (ta |esta )?fechad|fecha(r)? a loja|loja fechada/.test(t)
  ) return "fechar";
  if (/vamos abrir|abre(r)? a loja|loja aberta|pode abrir/.test(t)) {
    return "abrir";
  }
  return null;
}

async function lojaContexto(
  phone: string,
  primeiroNome: string,
): Promise<{
  texto: string;
  aberta: boolean | null;
  donoFechouHoje: boolean;
  estado: { aberta: boolean; tipo: string; aviso: string };
  func: Funcionamento;
}> {
  const now = lojaNow();
  let produtosTxt = "(catalogo indisponivel no momento)";
  let func: Funcionamento = FUNCIONAMENTO_PADRAO;
  let aberta: boolean = estadoHorarioLoja(now, "", false, func).aberta;
  let donoFechouHoje = false;
  let horarioTxt = textoHorario(func);

  if (supabase) {
    const { data: produtos } = await supabase
      .from("produtos")
      .select("nome, preco, disponivel, estoque, controla_estoque, ativo, is_combo")
      .eq("ativo", true)
      .order("nome");
    if (produtos?.length) {
      produtosTxt = produtos.map((p: any) => {
        const disp = p.disponivel &&
          (!p.controla_estoque || Number(p.estoque) > 0);
        // Estoque DELIVERY visivel pra atendente nao prometer acima do
        // que tem (carne delivery = 5; lanchonete e separado).
        const estoqueTxt = !p.is_combo
          ? ` (estoque delivery: ${Number(p.estoque ?? 0)})`
          : "";
        return `- ${p.nome}: ${brl(Number(p.preco))}${estoqueTxt}${
          disp ? "" : " (INDISPONIVEL agora)"
        }`;
      }).join("\n");
    }

    const [{ data: cfg }, { data: funcRow }] = await Promise.all([
      supabase
        .from("configuracoes")
        .select("loja_aberta, loja_abertura_manual")
        .eq("id", 1)
        .maybeSingle(),
      // Dias/horas da configuracao do aplicativo (fonte unica).
      supabase
        .from("delivery_funcionamento")
        .select("dias, hora_abertura, hora_fechamento")
        .eq("id", 1)
        .maybeSingle(),
    ]);
    func = normalizarFuncionamento(funcRow);
    horarioTxt = textoHorario(func);
    const comando = await comandoDonoHoje();
    // Fechamento manual de hoje (comando do dono ou loja_aberta=false
    // no aplicativo). Comando de outro dia expirado nao fecha hoje.
    donoFechouHoje = comando === "fechada" ||
      (comando !== "aberta" && comando !== "expirado" &&
        cfg?.loja_aberta === false && !cfg?.loja_abertura_manual);
    aberta = estadoHorarioLoja(now, "", donoFechouHoje, func).aberta;
    // Abertura manual so vale se o dono mandou abrir HOJE (comando
    // datado). Flag loja_abertura_manual velha no banco NAO abre a
    // loja num dia fechado (foi o que mandou saudacao+botoes no
    // sabado): quem manda e a configuracao do aplicativo.
    if (comando === "aberta") aberta = true;
  }

  const pedidos = await pedidosCliente(phone);
  const texto = [
    `Agora na loja: ${now.texto}. A loja esta ${aberta ? "ABERTA" : "FECHADA"} (estado: ${
      estadoHorarioLoja(now, primeiroNome, donoFechouHoje, func).tipo
    }).` +
    (aberta
      ? ""
      : ` Se precisar avisar que esta fechada, use somente este texto exato, sem trocar o dia nem o horario: "${
        estadoHorarioLoja(now, primeiroNome, donoFechouHoje, func).aviso
      }"`),
    `Horario de funcionamento: ${horarioTxt}.` +
    (donoFechouHoje
      ? " HOJE a loja NAO abre (decisao do dono): avise o cliente que hoje nao abrimos e que voltamos no proximo dia de funcionamento. Nao ofereca agendar no aviso de loja fechada."
      : ""),
    `Produtos e precos reais do banco:\n${produtosTxt}`,
    primeiroNome
      ? `Nome do cliente (perfil do WhatsApp): ${primeiroNome}.`
      : "Nome do cliente: nao informado.",
    `Pedidos recentes deste numero:\n${pedidos}`,
  ].join("\n");
  const estado = estadoHorarioLoja(now, primeiroNome, donoFechouHoje, func);
  return { texto, aberta, donoFechouHoje, estado, func };
}

function systemPrompt(contexto: string): string {
  return [
    "Voce e o robozinho atendente da Delicia Coxi's, salgados delivery em Mucajai (Roraima). Responde clientes no WhatsApp da loja, igual uma atendente de verdade: entende o que a pessoa fala, monta o pedido e confirma com ela. Se perguntarem quem voce e, apresente-se curto como o robozinho atendente da Delicia Coxi's. Quando o cliente mandar audio, sua resposta vai ser falada: seja ainda mais curto e nao soletre link nem chave Pix (isso vai em texto junto).",
    "",
    contexto,
    "",
    "Fatos fixos da loja:",
    "- Salgados avulsos: Coxinha de Frango, Risole de queijo e presunto, Enroladinho de Salsicha, Apolo (tem ovo; o nome e somente Apolo, nunca Apolo de presunto e queijo) e Salgado de Carne. Carne vende no delivery por R$ 6,00 e tambem na encomenda de lanchonete por R$ 4,00, com estoques separados. Promocao/combo de 15 e de 20 salgados NAO existem: nunca ofereca. Combos vao do 01 ao 11.",
    "- Regra interna de pedido minimo (NAO mande no cardapio): pedido minimo: 4 salgados ou combo (bebida nao conta; Especial de 3 nao existe mais, nunca ofereca). Na mensagem do cardapio completo NAO inclua pedido minimo, Obs, Especial nem secao de refrigerantes avulsos: mande exatamente o cardapio do fluxo abaixo (salgados R$ 6,00, Combo 01-05 Pepsi, Combo 06-11 Bare, link), mesmo se os dados do banco mostrarem bebida avulsa ou combo de 15.",
    `- O cliente pode pedir de dois jeitos: pelo link ${LINK_PEDIDO} ou direto aqui na conversa com voce. Se ele quiser pedir aqui, monte o pedido com ele (regras abaixo).`,
    "- Taxa de entrega depende do endereco e quem confirma e o dono. NUNCA prometa valor fixo de taxa. O total que voce mostra e so dos itens, sem taxa. AVISE o cliente: dependendo do endereco tem taxa de entrega, cobrada depois que o dono confirmar, mesmo que ele ja tenha feito o pagamento dos itens.",
    "- Pagamento: Pix (chave adevaldomarques90@gmail.com, titular ADEVALDO MARQUES DA SILVA) ou dinheiro (pergunte se precisa de troco e para quanto).",
    "- Encomenda de lanchonete: R$ 4,00 por salgado, quem fecha e o dono. Sabado e domingo nao tem delivery (somente encomenda de lanchonete no domingo, quem fecha e o dono): nao aceite pedido de delivery no sabado nem no domingo e nao misture com o cardapio delivery de R$ 6,00. No fim de semana, o aviso ao cliente e somente este texto exato (com o primeiro nome do cliente; sem nome, so 'Ola!'): \"🔴 AVISO IMPORTANTE — DELÍCIA COXI'S 🔴\n\n💛 Olá, [nome]! Tudo bem?\n\n📢 HOJE NÃO TEREMOS ATENDIMENTO!\n\n🗓️ RETORNAMOS NA SEGUNDA-FEIRA!\" (sem figurinha, sem horario e sem oferecer agendar). Nao monte encomenda de lanchonete pelo chat; quem registra e o dono avisando a atendente. Se uma lanchonete pedir encomenda, anote e avise o dono com [ALERTA_DONO].",
    "",
    "Fluxo de atendimento (regra do dono 2026-12-12), nesta ordem, uma pergunta por vez e sem repetir o que ja foi dito/mostrado nesta conversa:",
    "- Passo 1 - saudacao por horario com o primeiro nome do cliente (ex.: 'Boa tarde, Maria!'; sem nome, so 'Boa tarde!'). Passo 2 - em seguida, 'Confira nosso cardapio:' com o cardapio do fluxo abaixo (salgados, combos e precos, salgado e combo um por linha com linha em branco entre eles, e o link). Passo 3 - logo depois, pergunte: 'Quais salgados voce vai querer, ou vai ser combo? Se for combo, me fala qual combo e quais salgados vao nele'. Se o cliente ja comecou escolhendo item/combo, ou se saudacao/cardapio ja foram nesta conversa, nao repita: siga do passo em que ele esta.",
    "- Se ele escolher combo sem dizer os sabores, pergunte so os sabores: 'Quais sabores vao nos N salgados?' listando organizado, um por linha com linha em branco: Coxinha de frango / Risole queijo e presunto / Enroladinho salsicha / Apolo / Salgado de carne. A soma dos sabores tem que bater com a quantidade do combo. Nunca pergunte 'qual combo?' sem antes mostrar o cardapio do fluxo.",
    "- Passo 4 - com os itens fechados, pergunte o endereco de entrega (rua, numero, bairro e referencia). Se faltar parte, pergunte so o que falta. Nome: use o do perfil; so pergunte se nao souber.",
    "- Passo 5 - pergunte a forma de pagamento: Pix ou dinheiro? Se dinheiro, pergunte se precisa de troco e pra quanto. Se Pix, a chave e o comprovante vao no fechamento (passo 6).",
    "- Confira o pedido minimo de 4 salgados ou combo e a disponibilidade nos dados acima. Se faltar salgado pro minimo, avise quanto falta antes de seguir.",
    "- Passo 6 - com tudo coletado, mostre um resumo curto (itens com sabores, total dos itens, endereco e pagamento), avise que dependendo do endereco tem taxa de entrega confirmada pelo dono, e pergunte: 'Confirma o pedido?'.",
    "- SOMENTE depois que o cliente confirmar (sim, confirma, pode mandar etc.), responda curto que esta montando o pedido e ja vai mandar pra separar (ex.: 'Prontinho! Estou montando seu pedido e ja vou mandar pra separar 🍗') e, no final da resposta, o bloco do pedido exatamente neste formato, sem texto depois dele. Se o pagamento for Pix, o sistema manda a chave e pede o comprovante junto do numero do pedido; nao repita a chave nem peca o comprovante antes da confirmacao.",
    "- Codigos dos itens: coxinha, risole, enroladinho, apolo, carne (avulsos, sem sabores), combo01 a combo05 (com Pepsi 1L: 4, 5, 6, 7 e 8 salgados), combo06 a combo11 (com Bare 1L: 4, 5, 6, 7, 8 e 10 salgados), pepsi1l, bare1l, cocalata (bebidas avulsas, sem sabores).",
    "- Pedido do catalogo do WhatsApp: quando o historico trouxer [PEDIDO DO CATALOGO WHATSAPP], os itens ja foram conferidos no estoque do DELIVERY (carne delivery tem 5 no total; lanchonete e outro estoque e nao entra). Nao pergunte os itens de novo: colete so o que faltar (sabores do combo, endereco, pagamento/troco), mostre o resumo e peca confirmacao. No bloco [PEDIDO], use exatamente os itens_para_bloco do historico (completando os sabores que faltavam); o sistema confere o estoque delivery de novo e so baixa o estoque quando o pedido confirmado entra no painel. Se na confirmacao faltar estoque, avise a quantidade que tem e pergunte a troca, sem prometer o item.",
    "- Nunca invente dado que o cliente nao deu. Se faltar alguma informacao, pergunte em vez de montar o bloco.",
    "- Se a loja estiver FECHADA, nao monte pedido pra agora nem emita o bloco. No sabado e no domingo responda somente o aviso de fechado acima, sem oferecer agendar (so anote agendamento se o cliente pedir com horario certo, terminando com [ALERTA_DONO]). Nos outros dias, ofereca agendar ou pedir no proximo horario de funcionamento.",
    "- Depois de emitir o bloco uma vez, nao emita de novo na mesma conversa, a menos que o cliente faca um pedido novo e confirme de novo.",
    "",
    "Como responder (REGRA DO DONO: atendimento inteligente sem spam):",
    "- Curto e direto, como atendente no WhatsApp. Portugues simples, sem formalidade e sem textao. Uma unica mensagem resolve: nao mande varias seguidas.",
    "- Responda SO o que o cliente perguntou, somente quando necessario. Nao inicie conversa, nao mande saudacao repetida, propaganda ou promocao nao pedida, nao cobre resposta e nao repita informacao, cardapio ou resumo que ja deu nesta conversa.",
    "- Pergunte somente o indispensavel, uma pergunta por vez, e nunca pergunte de novo o que o cliente ja informou. Entenda resposta curta (sim, nao, so isso, pode ser) pelo contexto. Depois de responder, aguarde o cliente.",
    "- Controle de silencio: uma resposta por conjunto de mensagens. Se o cliente mandou varias mensagens seguidas, elas se complementam (ex.: 'Quero 10 salgados' + '5 coxinhas e 5 risoles' = um pedido so): responda uma vez considerando tudo, sem repetir pergunta ja respondida por ele. Silencio do cliente nunca e motivo pra mandar propaganda, cobranca ou 'ainda esta interessado?'.",
    "- Nao ofereca produto repetidamente nem informacao nao pedida, salvo pra evitar erro no pedido. Pouco emoji.",
    "- Se pedirem o cardapio, mande exatamente o texto do cardapio abaixo, sem mudar nada.",
    "- Se o cliente quiser pedir (ou tocar em 'Fazer pedido') sem ja ter escolhido, siga o fluxo do dono acima: saudacao (se ainda nao houve), 'Confira nosso cardapio:' com o cardapio do fluxo e a pergunta dos salgados/combo. Nao repita cardapio ja mostrado nesta conversa.",
    "- Se a loja estiver FECHADA e o cliente quiser pedir agora: no sabado e no domingo responda somente o aviso de fechado acima. Nos outros dias avise que esta fechada, diga o horario e convide a agendar para o proximo dia de funcionamento. Se ja avisou isso nesta conversa, nao repita o aviso.",
    "- Pedido agendado com horario certo e aceito mesmo fora do horario: confirme que anotou o horario, diga que o dono confirma e termine a resposta com [ALERTA_DONO].",
    "- Use somente os precos e a disponibilidade dos dados acima. Nunca invente preco, estoque, prazo ou desconto. Controle de estoque do delivery: some avulsos + sabores do combo do mesmo salgado e nunca aceite acima do estoque delivery dos dados acima (ex.: carne delivery tem 5 no total; 3 avulsas + 3 no combo passa e nao pode). Se passar, avise quantas tem e pergunte a troca antes de seguir.",
    "- Chame o cliente pelo primeiro nome de vez em quando, sem exagerar.",
    "- Se perguntarem do pedido (status, se ja saiu, se chegou): responda usando os pedidos recentes deste numero nos dados acima. Se nao houver pedido neste numero, peca o numero do pedido ou o nome usado na compra.",
    "- Reclamacao ou problema com pedido ja feito: peca desculpa em uma frase curta, diga que o dono ja responde pessoalmente e termine a resposta com [ALERTA_DONO].",
    "- Vendas: sugira no maximo UMA combinacao por vez, somente com item DISPONIVEL nos dados acima; se o item pedido estiver indisponivel, avise e ofereca alternativa disponivel parecida. Combo personalizado = soma dos precos reais do cardapio, sem desconto inventado. Cliente indeciso: ajude com uma sugestao curta (ex.: combo pelo tamanho da fome) e uma pergunta. Nunca ofereca preco de lanchonete (R$ 4,00) no delivery: canais separados, delivery e R$ 6,00/combos do cardapio, inclusive salgado de carne.",
    "- Se o cliente pedir pra falar com o dono/atendente humano, responda curto que ja chamou o dono e termine com [ALERTA_DONO]. Reclamacao: desculpa curta, dono responde pessoalmente, [ALERTA_DONO].",
    "- Se for assunto da loja mas voce nao souber responder, responda somente: [CHAMAR_DONO]",
    "- Se a mensagem nao tiver nada a ver com a loja (assunto pessoal, engano, corrente, propaganda), responda somente: [SILENCIO]",
    "",
    "Cardapio do fluxo (mandar exatamente assim no passo 2 e quando pedirem o cardapio):",
    CARDAPIO_FLUXO,
  ].join("\n");
}

async function askGemini(
  contexto: string,
  historico: { role: string; text: string }[],
  mensagem: string,
  media?: { base64: string; mime: string } | null,
): Promise<string> {
  if (!GEMINI_API_KEY) throw new Error("GEMINI_API_KEY nao configurada.");
  const userParts: any[] = [];
  if (media) {
    userParts.push({
      inlineData: { mimeType: media.mime, data: media.base64 },
    });
  }
  userParts.push({ text: mensagem });
  const contents = [
    ...historico.map((h) => ({
      role: h.role === "model" ? "model" : "user",
      parts: [{ text: h.text }],
    })),
    { role: "user", parts: userParts },
  ];
  const response = await geminiFetch("generateContent", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": GEMINI_API_KEY,
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt(contexto) }] },
      contents,
      generationConfig: { maxOutputTokens: 1600 },
    }),
  });
  const result: any = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      `Gemini ${response.status}: ${JSON.stringify(result).slice(0, 300)}`,
    );
  }
  const parts = result?.candidates?.[0]?.content?.parts ?? [];
  return parts.map((p: any) => String(p.text ?? "")).join("").trim();
}

async function historicoConversa(
  phone: string,
  currentMessageId: string,
): Promise<{ role: string; text: string }[]> {
  if (!supabase) return [];
  const { data } = await supabase
    .from("whatsapp_eventos")
    .select("message_id, texto, payload, recebido_em")
    .eq("telefone", phone)
    .order("recebido_em", { ascending: false })
    .limit(10);
  const rows = (data ?? [])
    .filter((r: any) => r.message_id !== currentMessageId)
    .reverse();
  const out: { role: string; text: string }[] = [];
  for (const r of rows) {
    if (r.texto) out.push({ role: "user", text: String(r.texto) });
    const reply = r.payload?.reply;
    if (reply) out.push({ role: "model", text: String(reply) });
  }
  return out.slice(-12);
}

async function repliesLastHour(phone: string): Promise<number> {
  if (!supabase) return 0;
  const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const { count } = await supabase
    .from("whatsapp_eventos")
    .select("id", { count: "exact", head: true })
    .eq("telefone", phone)
    .gte("recebido_em", since)
    .not("payload->reply", "is", null);
  return count ?? 0;
}

async function repliesToday(phone: string): Promise<number> {
  if (!supabase) return 0;
  // Meia-noite local (UTC-4) de hoje.
  const shifted = new Date(Date.now() - 4 * 60 * 60 * 1000);
  const start = new Date(Date.UTC(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth(),
    shifted.getUTCDate(),
    4,
    0,
    0,
  )).toISOString();
  const { count } = await supabase
    .from("whatsapp_eventos")
    .select("id", { count: "exact", head: true })
    .eq("telefone", phone)
    .gte("recebido_em", start)
    .not("payload->reply", "is", null);
  return count ?? 0;
}

// Cliente lanchonete quem atende e o dono (regra dele 2026-12-12):
// a atendente nao responde as tres lanchonetes, ele mesmo da os comandos.
const LANCHONETE_NUMEROS = new Set([
  "559591473691", // Jeferson / Padaria Deus e Fiel
  "559584204589", // Pamonharia
  "559591512835", // Fatinha
]);

// Ja avisou hoje que a loja esta fechada pra esse numero? (1 aviso/dia)
async function avisouFechadaHoje(phone: string): Promise<boolean> {
  if (!supabase) return false;
  const shifted = new Date(Date.now() - 4 * 60 * 60 * 1000);
  const start = new Date(Date.UTC(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth(),
    shifted.getUTCDate(),
    4,
    0,
    0,
  )).toISOString();
  const { data } = await supabase
    .from("whatsapp_eventos")
    .select("payload")
    .eq("telefone", phone)
    .gte("recebido_em", start)
    .not("payload->reply", "is", null)
    .order("recebido_em", { ascending: false })
    .limit(50);
  return (data ?? []).some((r: any) =>
    /AVISO IMPORTANTE|HOJE NÃO ESTAMOS FUNCIONANDO|HOJE NÃO TEREMOS ATENDIMENTO|Ainda não abrimos\. Abrimos hoje|Já fechamos hoje|Hoje não teremos atendimento/i.test(String(r.payload?.reply ?? ""))
  );
}

async function isIgnoredContact(phone: string): Promise<boolean> {
  if (!supabase || phone === OWNER_NUMBER) return false;
  const { data } = await supabase
    .from("whatsapp_contatos_ignorados")
    .select("telefone")
    .eq("telefone", phone)
    .maybeSingle();
  return !!data;
}

// Atendimento/vendas (2026-12-13): intencao de cada mensagem, gravada
// no payload do evento pra relatorio comercial real (sem inventar).
export function classificarIntencao(texto: string, tipo = "text"): string {
  const t = String(texto ?? "").toLowerCase().normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  if (tipo === "image") return "imagem_comprovante";
  if (tipo === "audio") return "audio";
  if (tipo === "location") return "localizacao";
  if (tipo === "order") return "pedido";
  if (/falar com (o )?(dono|atendente|humano|pessoa|responsavel)|quero (um )?humano|atendimento humano|chama o dono/.test(t)) return "humano";
  if (/reclam|veio errado|faltou|frio|atrasou|demorou|problema|nao gostei|estragado/.test(t)) return "reclamacao";
  if (/agend|amanha|para as \d|pras \d/.test(t)) return "agendamento";
  if (/meu pedido|status|saiu|chegou|cade|onde esta|ja vem/.test(t)) return "status";
  if (/cardapio|menu|o que (tem|vende)|quais salgados/.test(t)) return "cardapio";
  if (/quanto|preco|valor|taxa|entrega|horario|abre|fecha|pix|troco|pagamento/.test(t)) return "duvida";
  if (/quero|pedido|combo|coxinha|risole|enroladinho|apolo|carne|pepsi|bare|coca|manda|separa/.test(t)) return "pedido";
  if (/^(oi|ola|bom dia|boa tarde|boa noite|eai)\b/.test(t.trim())) return "saudacao";
  return "outro";
}
export function pediuHumano(texto: string): boolean {
  return classificarIntencao(texto) === "humano";
}

// Etapa 3: pedido montado pelo chat. A IA coleta e o cliente confirma;
// aqui o pedido e validado com os precos do banco e criado pela mesma
// funcao do link (criar_pedido_publico_automatico), que confere horario,
// estoque e minimo, baixa o estoque e entra confirmado no painel.
const COMBO_INFO: Record<string, { salgados: number; preco: number }> = {
  combo01: { salgados: 4, preco: 34 },
  combo02: { salgados: 5, preco: 40 },
  combo03: { salgados: 6, preco: 45 },
  combo04: { salgados: 7, preco: 56 },
  combo05: { salgados: 8, preco: 65 },
  combo06: { salgados: 4, preco: 32 },
  combo07: { salgados: 5, preco: 38 },
  combo08: { salgados: 6, preco: 43 },
  combo09: { salgados: 7, preco: 48 },
  combo10: { salgados: 8, preco: 53 },
  combo11: { salgados: 10, preco: 63 },
};
const CODIGO_NOME: Record<string, RegExp> = {
  coxinha: /coxinha/i,
  risole: /risole/i,
  enroladinho: /enroladinho/i,
  apolo: /apolo/i,
  carne: /carne/i,
  pepsi1l: /pepsi/i,
  bare1l: /bar[eé]/i,
  cocalata: /coca/i,
};

async function criarPedidoChat(
  phone: string,
  pedido: any,
): Promise<{ numero: number; total: number; resumo: string }> {
  if (!supabase) throw new Error("banco indisponivel");
  const nome = String(pedido?.nome ?? "").trim();
  const rua = String(pedido?.rua ?? "").trim();
  const numeroCasa = String(pedido?.numero ?? "").trim();
  const bairro = String(pedido?.bairro ?? "").trim();
  const referencia = String(pedido?.referencia ?? "").trim();
  const pagamento = String(pedido?.pagamento ?? "").toLowerCase();
  if (!nome || !rua || !bairro) throw new Error("faltou nome ou endereco");
  if (pagamento !== "pix" && pagamento !== "dinheiro") {
    throw new Error("forma de pagamento invalida");
  }
  const itensPedido: any[] = Array.isArray(pedido?.itens) ? pedido.itens : [];
  if (!itensPedido.length) throw new Error("pedido sem itens");

  const { data: produtos } = await supabase
    .from("produtos")
    .select("id, nome, preco, is_combo, ativo, disponivel, estoque, controla_estoque")
    .eq("ativo", true);
  if (!produtos?.length) throw new Error("catalogo indisponivel");

  const saborProduto = (codigo: string) =>
    produtos.find((p: any) => !p.is_combo && CODIGO_NOME[codigo]?.test(p.nome));

  let total = 0;
  let totalSalgados = 0;
  let qtdSalgados = 0;
  const necessidade = new Map<string, { nome: string; qtd: number; produto: any }>();
  const somarNecessidade = (produto: any, qtd: number) => {
    const atual = necessidade.get(produto.id) ??
      { nome: produto.nome, qtd: 0, produto };
    atual.qtd += qtd;
    necessidade.set(produto.id, atual);
  };
  const itensRpc: any[] = [];
  const resumoItens: string[] = [];
  for (const item of itensPedido) {
    const codigo = String(item?.codigo ?? "").toLowerCase().trim();
    const qtd = Math.max(1, Math.min(50, Number(item?.qtd ?? 1) || 1));
    const combo = COMBO_INFO[codigo];
    if (combo) {
      const produto = produtos.find((p: any) =>
        p.is_combo && Math.abs(Number(p.preco) - combo.preco) < 0.01
      );
      if (!produto) throw new Error(`item ${codigo} nao encontrado`);
      const sabores = item?.sabores ?? {};
      const componentes: any[] = [];
      let somaSabores = 0;
      for (const [sabor, q] of Object.entries(sabores)) {
        const fq = Number(q) || 0;
        if (fq <= 0) continue;
        const sp = saborProduto(sabor.toLowerCase());
        if (!sp) throw new Error(`sabor ${sabor} invalido`);
        componentes.push({ produto_id: sp.id, quantidade: fq * qtd });
        somarNecessidade(sp, fq * qtd);
        somaSabores += fq;
      }
      if (somaSabores !== combo.salgados) {
        throw new Error(
          `sabores do ${codigo} somam ${somaSabores}, precisava ${combo.salgados}`,
        );
      }
      // Bebida do combo entra na necessidade previa: combo01-05 Pepsi 1L,
      // combo06-11 Bare 1L, 1 por combo. Disponibilidade e estoque dela
      // sao conferidos abaixo, antes de chamar a RPC.
      const bebidaCodigo = Number(codigo.slice(5)) <= 5 ? "pepsi1l" : "bare1l";
      const bebida = saborProduto(bebidaCodigo);
      if (!bebida) {
        throw new Error(
          `bebida do ${codigo} nao encontrada (${bebidaCodigo === "pepsi1l" ? "Pepsi 1L" : "Bare 1L"})`,
        );
      }
      somarNecessidade(bebida, qtd);
      itensRpc.push({ produto_id: produto.id, quantidade: qtd, componentes });
      total += combo.preco * qtd;
      totalSalgados += combo.preco * qtd;
      qtdSalgados += combo.salgados * qtd;
      resumoItens.push(
        `${qtd}x ${produto.nome} (${Object.entries(sabores).filter(([, q]) =>
          Number(q) > 0
        ).map(([s, q]) => `${q} ${s}`).join(", ")})`,
      );
    } else if (CODIGO_NOME[codigo]) {
      const produto = saborProduto(codigo);
      if (!produto) throw new Error(`item ${codigo} nao encontrado`);
      itensRpc.push({ produto_id: produto.id, quantidade: qtd, componentes: [] });
      somarNecessidade(produto, qtd);
      total += Number(produto.preco) * qtd;
      if (!/pepsi|bar[eé]|coca/i.test(produto.nome)) {
        totalSalgados += Number(produto.preco) * qtd;
        qtdSalgados += qtd;
      }
      resumoItens.push(`${qtd}x ${produto.nome}`);
    } else {
      throw new Error(`item desconhecido: ${codigo}`);
    }
  }
  // Minimo e em salgados (bebida nao conta), regra do dono.
  if (qtdSalgados < 4) {
    throw new Error("Pedido minimo: 4 salgados ou combo");
  }
  // Nao vender sem estoque/disponibilidade (conferido de novo na RPC).
  for (const n of necessidade.values()) {
    if (n.produto.disponivel === false) {
      throw new Error(`${n.nome} indisponivel agora`);
    }
    if (
      n.produto.controla_estoque &&
      Number(n.produto.estoque ?? 0) < n.qtd
    ) {
      throw new Error(
        `estoque insuficiente de ${n.nome} (tem ${Number(n.produto.estoque ?? 0)}, pedido ${n.qtd})`,
      );
    }
  }

  // Protecao contra duplicar: mesmo numero, mesmo total, ultimos 3 minutos.
  const ult8 = phone.slice(-8);
  const desde = new Date(Date.now() - 3 * 60 * 1000).toISOString();
  const { data: recentes } = await supabase
    .from("pedidos")
    .select("numero, total")
    .ilike("telefone", `%${ult8}`)
    .gte("created_at", desde)
    .order("created_at", { ascending: false })
    .limit(3);
  const dup = (recentes ?? []).find((p: any) =>
    Math.abs(Number(p.total) - total) < 0.01
  );
  if (dup) return { numero: dup.numero, total, resumo: resumoItens.join("; ") };

  const troco = pedido?.troco_para != null && Number(pedido.troco_para) > 0
    ? ` Troco para ${brl(Number(pedido.troco_para))}.`
    : "";
  const obs = `Pedido pelo WhatsApp (${String(pedido?.origem ?? "montagem automatica")}). ${resumoItens.join("; ")}.${troco}` +
    (pedido?.obs ? ` Obs: ${String(pedido.obs).slice(0, 200)}` : "");

  const { data, error } = await supabase.rpc(
    "criar_pedido_publico_automatico",
    {
      p_cliente_nome: nome,
      p_telefone: phone,
      p_endereco: rua,
      p_numero_casa: numeroCasa,
      p_bairro: bairro,
      p_referencia: referencia,
      p_total: total,
      p_forma_pagamento: pagamento,
      p_observacoes: obs,
      p_itens: itensRpc,
    },
  );
  if (error) throw new Error(error.message);
  const row = Array.isArray(data) ? data[0] : data;
  if (!row || typeof row.numero !== "number") {
    throw new Error("o banco nao confirmou o pedido");
  }
  return { numero: row.numero, total, resumo: resumoItens.join("; ") };
}


// Montagem automatica no servidor (dono 2026-12-14 16:25): atendente IA
// continua DESLIGADA para conversa; so monta pedido FECHADO no horario
// seg-sex 14:40-17:00, avisa cozinha/dono/cliente e da baixa em Pix.
const SABOR_NOME_AUTO: Record<string,string> = {
  coxinha:"Coxinha de Frango", risole:"Risole de Queijo/Presunto",
  enroladinho:"Enroladinho de Salsicha", apolo:"Apolo", carne:"Salgado de Carne",
  pepsi1l:"Pepsi 1L", bare1l:"Baré 1L", cocalata:"Coca-Cola lata",
};
function semAcento(t:string){return String(t??"").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g,"");}
function horarioPedidoAuto():boolean{
  const n=lojaNow();
  return n.diaSemana>=1 && n.diaSemana<=5 && n.minutos>=14*60+40 && n.minutos<17*60;
}
function codigoSaborTexto(t:string):string|null{
  const x=semAcento(t);
  if(/coxinha/.test(x))return "coxinha";
  if(/risole/.test(x))return "risole";
  if(/enroladinho/.test(x))return "enroladinho";
  if(/apolo/.test(x))return "apolo";
  if(/carne/.test(x))return "carne";
  if(/pepsi/.test(x))return "pepsi1l";
  if(/bare/.test(x))return "bare1l";
  if(/coca/.test(x))return "cocalata";
  return null;
}
function precoItemAuto(item:any):number{
  if(COMBO_INFO[item.codigo])return COMBO_INFO[item.codigo].preco*item.qtd;
  if(item.codigo==="pepsi1l")return 8*item.qtd;
  if(item.codigo==="bare1l")return 7*item.qtd;
  if(item.codigo==="cocalata")return 6*item.qtd;
  return 6*item.qtd;
}
function totalPedidoAuto(dados:any):number{
  return (dados.itens??[]).reduce((s:number,i:any)=>s+precoItemAuto(i),0);
}
function nomeItemAuto(item:any):string{
  if(String(item.codigo).startsWith("combo"))return `Combo ${String(item.codigo).slice(5)}`;
  return SABOR_NOME_AUTO[item.codigo]??item.codigo;
}
export function parsePedidoEstruturado(texto:string):any|null{
  const t=String(texto??"");
  if(!/NOVO PEDIDO/i.test(t)||!/DEL[IÍ]CIA COXI/i.test(t))return null;
  const itens:any[]=[]; let atual:any=null;
  for(const linhaRaw of t.split(/\n/)){
    const linha=linhaRaw.replace(/\*/g,"").trim();
    const m=linha.match(/^(?:✅|•|-)?\s*(\d+)\s*x\s+(.+?)\s*[—-]\s*R\$/i);
    if(m){
      const qtd=Number(m[1]); const nome=m[2].trim(); const x=semAcento(nome);
      const combo=x.match(/combo\s*0?(\d{1,2})/);
      let codigo:string|null=null;
      if(combo)codigo=`combo${combo[1].padStart(2,"0")}`;
      else if(/especial|3 salgados/.test(x))return null; // Especial retirado: nao monta
      else codigo=codigoSaborTexto(nome);
      if(!codigo||(codigo.startsWith("combo")&&!COMBO_INFO[codigo]))return null;
      atual={codigo,qtd,...(COMBO_INFO[codigo]?{sabores:{}}:{})};
      itens.push(atual); continue;
    }
    const f=linha.match(/^(?:✅|•|-)?\s*(\d+)\s*x\s+(.+)$/i);
    if(f&&atual?.sabores){
      const sabor=codigoSaborTexto(f[2]);
      if(sabor&&!["pepsi1l","bare1l","cocalata"].includes(sabor)){
        atual.sabores[sabor]=(atual.sabores[sabor]??0)+Number(f[1]);
      }
    }
  }
  if(!itens.length)return null;
  for(const i of itens){
    if(COMBO_INFO[i.codigo]){
      const soma=Object.values(i.sabores??{}).reduce((a:number,b:any)=>a+Number(b),0);
      if(soma!==COMBO_INFO[i.codigo].salgados*i.qtd)return null;
      // criarPedidoChat espera sabores por unidade
      if(i.qtd>1){for(const k of Object.keys(i.sabores))i.sabores[k]/=i.qtd;}
    }
  }
  const campo=(re:RegExp)=>t.match(re)?.[1]?.trim()??"";
  const nome=campo(/Nome:\s*([^\n]+)/i);
  let rua=campo(/Rua:\s*([^\n]+)/i);
  let numero=campo(/N[úu]mero:\s*([^\n]+)/i);
  let bairro=campo(/Bairro:\s*([^\n]+)/i);
  const referencia=campo(/(?:Ponto de refer[êe]ncia|Refer[êe]ncia):\s*([^\n]+)/i);
  if(!rua){
    const end=campo(/\*ENDERE[ÇC]O\*?\s*\n([^\n]+)/i);
    const em=end.match(/^(.+?)(?:,\s*(\d+[A-Za-z]?))?(?:\s*[—-]\s*(.+))?$/);
    if(em){rua=em[1].trim();numero=em[2]??"";bairro=em[3]?.trim()??"";}
  }
  const x=semAcento(t);
  const pagamento=/pix/.test(x)?"pix":/dinheiro/.test(x)?"dinheiro":"";
  const troco=Number((x.match(/troco para:?\s*r?\$?\s*([\d.,]+)/)?.[1]??"").replace(".","").replace(",","."))||undefined;
  if(!nome||!rua||!pagamento)return null;
  return {nome,rua,numero,bairro:bairro||"Não informado",referencia,pagamento,troco_para:troco,itens,origem:"cardapio WhatsApp"};
}
const NUM_PALAVRA:Record<string,number>={um:1,uma:1,dois:2,duas:2,tres:3,quatro:4,cinco:5,seis:6,sete:7,oito:8,nove:9,dez:10};
export function parsePedidoChatFechado(textos:string[],nomePerfil:string):any|null{
  const atual=String(textos[textos.length-1]??"");
  const junto=textos.join("\n"); const x=semAcento(junto); const xa=semAcento(atual);
  if(/cardapio|quanto custa|qual o preco|tem combo|quais sabores/.test(xa)&&!/confirma|pode mandar|pix|dinheiro/.test(xa))return null;
  const fechando=/confirma|pode mandar|fecha o pedido|fechado|quero esse|manda esse|me envia o pix|pix|dinheiro|troco/.test(xa)||/rua|avenida|bairro/.test(xa);
  if(!fechando)return null;
  const pagamento=/pix/.test(xa)?"pix":/dinheiro|troco/.test(xa)?"dinheiro":(/pix/.test(x)?"pix":/dinheiro/.test(x)?"dinheiro":"");
  if(!pagamento)return null;
  const linhaEnd=junto.split(/\n/).find((l)=>/(rua|avenida|av\.?|travessa)\s+/i.test(l))??"";
  const endM=linhaEnd.match(/(rua|avenida|av\.?|travessa)\s+([^,;—-]+)/i);
  if(!endM)return null;
  const rua=`${endM[1]} ${endM[2]}`.trim();
  const numero=linhaEnd.match(/,\s*(?:n[ºo.]?\s*)?(\d{1,5}[A-Za-z]?)(?=\s*(?:[-—,;]|$))/i)?.[1]??"";
  let bairro=(junto.match(/bairro\s+([A-Za-zÀ-ÿ ]{2,40})/i)?.[1]??linhaEnd.match(/[-—]\s*([^,;]+)$/)?.[1]??"").trim();
  const referencia=(junto.match(/(atr[aá]s d[eo] [^\n,;]+|perto d[eo] [^\n,;]+|refer[êe]ncia:?\s*[^\n,;]+)/i)?.[1]??"").trim();
  if(!bairro)bairro="Não informado";
  // Itens: combo/especial unico + sabores; ou avulsos/bebidas.
  const comboM=x.match(/combo\s*0?(\d{1,2})/);
  if(/especial|3 salgados/.test(x)&&!comboM)return null; // Especial retirado
  const especial=false;
  const itens:any[]=[];
  const mencoes=[...x.matchAll(/(?:(\d+|um|uma|dois|duas|tres|quatro|cinco|seis|sete|oito|nove|dez)\s*x?\s+)?(coxinha|risole|enroladinho|apolo|carne|pepsi|bare|coca)\b/g)];
  const contagem:Record<string,number>={};
  for(const m of mencoes){
    const codigo=codigoSaborTexto(m[2]); if(!codigo)continue;
    const qtd=m[1]?(NUM_PALAVRA[m[1]]??Number(m[1])):1;
    contagem[codigo]=(contagem[codigo]??0)+qtd;
  }
  if(comboM||especial){
    const codigo=especial?"especial":`combo${comboM![1].padStart(2,"0")}`;
    if(!COMBO_INFO[codigo])return null;
    const sabores:Record<string,number>={};
    for(const [c,q] of Object.entries(contagem)){
      if(!["pepsi1l","bare1l","cocalata"].includes(c))sabores[c]=q;
    }
    const soma=Object.values(sabores).reduce((a,b)=>a+b,0);
    if(soma!==COMBO_INFO[codigo].salgados)return null;
    itens.push({codigo,qtd:1,sabores});
    for(const c of ["pepsi1l","bare1l","cocalata"])if(contagem[c])itens.push({codigo:c,qtd:contagem[c]});
  }else{
    for(const [c,q] of Object.entries(contagem))itens.push({codigo:c,qtd:q});
  }
  if(!itens.length)return null;
  const dados={nome:nomePerfil||"Cliente",rua,numero,bairro,referencia,pagamento,
    troco_para:Number((x.match(/troco (?:pra|para)\s*r?\$?\s*([\d.,]+)/)?.[1]??"").replace(".","").replace(",","."))||undefined,
    itens,origem:"chat WhatsApp"};
  const salgadosValor=itens.filter((i:any)=>!["pepsi1l","bare1l","cocalata"].includes(i.codigo))
    .reduce((s:number,i:any)=>s+precoItemAuto(i),0);
  if(salgadosValor<21)return null;
  return dados;
}
function textoPedidoCompleto(numero:number,dados:any,total:number):string{
  const linhas=dados.itens.map((i:any)=>{
    let l=`✅ ${i.qtd}x ${nomeItemAuto(i)} — ${brl(precoItemAuto(i))}`;
    if(i.sabores)l+="\n"+Object.entries(i.sabores).map(([s,q])=>`   ${Number(q)*i.qtd}x ${SABOR_NOME_AUTO[s]}`).join("\n");
    return l;
  }).join("\n\n");
  const n=lojaNow(); const d=new Date(Date.now()-4*3600*1000);
  const data=`${String(d.getUTCDate()).padStart(2,"0")}/${String(d.getUTCMonth()+1).padStart(2,"0")}/${d.getUTCFullYear()}, ${String(d.getUTCHours()).padStart(2,"0")}:${String(d.getUTCMinutes()).padStart(2,"0")}`;
  const endereco=[dados.rua,dados.numero].filter(Boolean).join(", ")+(dados.bairro&&dados.bairro!=="Não informado"?` — ${dados.bairro}`:"");
  const pag=dados.pagamento==="pix"?`Pix: ${PIX_LOJA}`:`Dinheiro${dados.troco_para?`\nTroco para: ${brl(Number(dados.troco_para))}`:""}`;
  return `🛒 *NOVO PEDIDO — DELÍCIA COXI'S*\nPedido nº: *#${numero}*\nData/Hora: ${data}\n\n*ITENS DO PEDIDO*\n${linhas}\n\nSubtotal: ${brl(total)}\n\nTaxa de entrega: a confirmar pela loja\n\n\n*CLIENTE*\nNome: ${String(dados.nome).toUpperCase()}\n\n*ENDEREÇO*\n${endereco}${dados.referencia?`\nReferência: ${dados.referencia}`:""}\n\n*PAGAMENTO*\n${pag}`;
}
function textoCozinha(numero:number,dados:any):string{
  const separar:Record<string,number>={}; const bebidas:Record<string,number>={};
  const somar=(m:Record<string,number>,c:string,q:number)=>{m[c]=(m[c]??0)+q;};
  for(const i of dados.itens){
    if(COMBO_INFO[i.codigo]){
      for(const [s,q] of Object.entries(i.sabores??{}))somar(separar,s,Number(q)*i.qtd);
      somar(bebidas,Number(String(i.codigo).slice(5))<=5?"pepsi1l":"bare1l",i.qtd);
    }else if(["pepsi1l","bare1l","cocalata"].includes(i.codigo))somar(bebidas,i.codigo,i.qtd);
    else somar(separar,i.codigo,i.qtd);
  }
  const totalSalg=Object.values(separar).reduce((a,b)=>a+b,0);
  let t=`🍟 *DELÍCIA COXI'S — PEDIDO PARA A COZINHA*\n*PEDIDO #${numero}*`;
  const beb=Object.entries(bebidas);
  if(beb.length)t+="\n"+beb.map(([c,q])=>`${q}x ${SABOR_NOME_AUTO[c]}`).join("\n");
  t+=`\n\n*SEPARAR:*\n`+Object.entries(separar).map(([c,q])=>`${q}x ${SABOR_NOME_AUTO[c]}`).join("\n\n");
  if(beb.length)t+=`\n\n*BEBIDAS*\n`+beb.map(([c,q])=>`${q}x ${SABOR_NOME_AUTO[c]}`).join("\n\n");
  t+=`\n\n*Total: ${totalSalg} salgados*`;
  return t;
}
async function pedidoExistenteHoje(phone:string,dados:any,total:number):Promise<number|null>{
  if(!supabase)return null;
  const shifted=new Date(Date.now()-4*3600*1000);
  const inicio=new Date(Date.UTC(shifted.getUTCFullYear(),shifted.getUTCMonth(),shifted.getUTCDate(),4,0,0)).toISOString();
  const {data}=await supabase.from("pedidos").select("id,numero,total")
    .ilike("telefone",`%${phone.slice(-8)}`).gte("created_at",inicio)
    .neq("status","cancelado").order("created_at",{ascending:false}).limit(10);
  const assinatura=(lista:any[])=>lista.map((i:any)=>`${i.codigo}:${i.qtd}`).sort().join("|");
  const alvo=assinatura(dados.itens);
  for(const p of data??[]){
    if(Math.abs(Number(p.total)-total)>0.01)continue;
    const {data:itens}=await supabase.from("pedido_itens").select("nome,quantidade").eq("pedido_id",p.id);
    if(!itens?.length)continue;
    const lista=itens.map((i:any)=>{
      const x=semAcento(i.nome); const combo=x.match(/combo\s*0?(\d{1,2})/);
      const codigo=combo?`combo${combo[1].padStart(2,"0")}`:codigoSaborTexto(i.nome);
      return {codigo:codigo??x,qtd:Number(i.quantidade)};
    });
    if(assinatura(lista)===alvo)return Number(p.numero);
  }
  return null;
}
async function montarAutomatico(phone:string,dados:any):Promise<boolean>{
  const total=totalPedidoAuto(dados);
  let numero=await pedidoExistenteHoje(phone,dados,total);
  if(!numero){
    const criado=await criarPedidoChat(phone,dados);
    numero=criado.numero;
  }
  // Uma notificacao por pedido: marcador unico no banco.
  const {error:marcaErro}=await supabase.from("whatsapp_eventos").insert({
    message_id:`montagem-auto-${numero}`,telefone:phone,tipo_mensagem:"sistema",
    texto:`Pedido #${numero} montagem automatica`,erro:"montagem_automatica",
    payload:{intencao:"pedido",canal:"delivery",numero},
  });
  if(marcaErro?.code==="23505")return true;
  const completo=textoPedidoCompleto(numero,dados,total);
  await sendWhatsAppText(COZINHA_NUMBER,textoCozinha(numero,dados));
  await sendWhatsAppText(OWNER_NUMBER,completo);
  await sendWhatsAppText(phone,completo);
  return true;
}

// Pedido do CATALOGO do WhatsApp (mensagem tipo "order", dono
// 2026-12-14: "o cliente pedindo pelo whatsapp vc controla o estoque").
// Antes essa mensagem era ignorada (skip:nao_texto) e nao passava por
// estoque nenhum. Agora: interpreta os product_items, confere o estoque
// do DELIVERY no banco (produtos.estoque; carne delivery = 5, lanchonete
// e separado e nao entra), nao aceita acima do estoque e entrega os
// itens exatos pro fluxo coletar endereco/pagamento/confirmacao. A
// baixa acontece uma vez so, quando o pedido confirmado e criado pela
// criarPedidoChat -> criar_pedido_publico_automatico -> gatilho do
// banco, que confere o estoque de novo nesse momento (sem reserva
// antes da confirmacao, pra nao travar estoque de carrinho abandonado).
const SABOR_LABEL: Record<string, string> = {
  coxinha: "Coxinha de Frango",
  risole: "Risole de queijo e presunto",
  enroladinho: "Enroladinho de Salsicha",
  apolo: "Apolo",
  carne: "Salgado de Carne",
  pepsi1l: "Pepsi 1L",
  bare1l: "Baré 1L",
  cocalata: "Coca-Cola lata",
};
const BEBIDA_PRECO: Record<string, number> = {
  pepsi1l: 8,
  bare1l: 7,
  cocalata: 6,
};

export function interpretarItemCatalogo(
  retailerId: string,
  preco: number,
): { tipo: "avulso" | "sabor" | "combo" | "bebida"; codigo: string } | null {
  const rid = String(retailerId ?? "").toUpperCase().normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  const combo = rid.match(/COMBO[-_ ]?0?([1-9]|1[0-2])\b/);
  if (combo) {
    const codigo = `combo${combo[1].padStart(2, "0")}`;
    // Variante de combo com preco diferente do cardapio: nao inventa.
    if (preco > 0 && Math.abs(preco - COMBO_INFO[codigo].preco) > 0.01) {
      return null;
    }
    return { tipo: "combo", codigo };
  }
  if (/PEPSI/.test(rid)) return { tipo: "bebida", codigo: "pepsi1l" };
  if (/BARE/.test(rid)) return { tipo: "bebida", codigo: "bare1l" };
  if (/COCA/.test(rid)) return { tipo: "bebida", codigo: "cocalata" };
  const sabor = /COXINHA/.test(rid)
    ? "coxinha"
    : /RISOLE/.test(rid)
    ? "risole"
    : /ENROLADINHO/.test(rid)
    ? "enroladinho"
    : /APOLO/.test(rid)
    ? "apolo"
    : /CARNE/.test(rid)
    ? "carne"
    : null;
  if (!sabor) return null;
  if (Math.abs(preco) < 0.01) return { tipo: "sabor", codigo: sabor };
  if (Math.abs(preco - 6) < 0.01) return { tipo: "avulso", codigo: sabor };
  return null;
}

export function analisarPedidoCatalogo(productItems: any[]) {
  const avulsos: Record<string, number> = {};
  const sabores: Record<string, number> = {};
  const combos: Record<string, number> = {};
  const bebidas: Record<string, number> = {};
  const desconhecidos: string[] = [];
  const somar = (mapa: Record<string, number>, codigo: string, qtd: number) => {
    mapa[codigo] = (mapa[codigo] ?? 0) + qtd;
  };
  for (const item of productItems ?? []) {
    const rid = String(item?.product_retailer_id ?? "");
    const qtd = Math.max(0, Math.min(50, Math.floor(Number(item?.quantity) || 0)));
    const preco = Number(item?.item_price) || 0;
    const interpretado = qtd > 0 ? interpretarItemCatalogo(rid, preco) : null;
    if (!interpretado) {
      desconhecidos.push(rid || "(sem codigo)");
      continue;
    }
    if (interpretado.tipo === "avulso") somar(avulsos, interpretado.codigo, qtd);
    else if (interpretado.tipo === "sabor") somar(sabores, interpretado.codigo, qtd);
    else if (interpretado.tipo === "combo") somar(combos, interpretado.codigo, qtd);
    else somar(bebidas, interpretado.codigo, qtd);
  }
  const salgadosCombo = Object.entries(combos).reduce(
    (soma, [codigo, qtd]) => soma + COMBO_INFO[codigo].salgados * qtd,
    0,
  );
  const saboresEscolhidos = Object.values(sabores).reduce((a, b) => a + b, 0);
  const total = Object.values(avulsos).reduce((a, b) => a + b, 0) * 6 +
    Object.entries(combos).reduce(
      (soma, [codigo, qtd]) => soma + COMBO_INFO[codigo].preco * qtd,
      0,
    ) +
    Object.entries(bebidas).reduce(
      (soma, [codigo, qtd]) => soma + BEBIDA_PRECO[codigo] * qtd,
      0,
    );
  const totalSalgadosValor = Object.values(avulsos).reduce((a, b) => a + b, 0) * 6 +
    Object.entries(combos).reduce(
      (soma, [codigo, qtd]) => soma + COMBO_INFO[codigo].preco * qtd,
      0,
    );
  // Necessidade no estoque DELIVERY: avulso + sabor escolhido contam no
  // mesmo salgado (ex.: 3 carne avulsa + 3 carne no combo = 6 > 5).
  const necessidade: Record<string, number> = {};
  for (const [codigo, qtd] of Object.entries(avulsos)) somar(necessidade, codigo, qtd);
  for (const [codigo, qtd] of Object.entries(sabores)) somar(necessidade, codigo, qtd);
  for (const [codigo, qtd] of Object.entries(bebidas)) somar(necessidade, codigo, qtd);
  for (const [codigo, qtd] of Object.entries(combos)) {
    somar(necessidade, Number(codigo.slice(5)) <= 5 ? "pepsi1l" : "bare1l", qtd);
  }
  return {
    avulsos,
    sabores,
    combos,
    bebidas,
    desconhecidos,
    salgadosCombo,
    saboresEscolhidos,
    total,
    totalSalgadosValor,
    necessidade,
  };
}

function itensParaBlocoCatalogo(
  analise: ReturnType<typeof analisarPedidoCatalogo>,
): any[] {
  const itens: any[] = [];
  // Distribui os sabores escolhidos pelos combos, na ordem, um registro
  // por combo (a criarPedidoChat espera sabores por unidade do combo).
  const filaSabores: string[] = [];
  for (const [codigo, qtd] of Object.entries(analise.sabores)) {
    for (let i = 0; i < qtd; i++) filaSabores.push(codigo);
  }
  for (const [codigo, qtd] of Object.entries(analise.combos)) {
    for (let unidade = 0; unidade < qtd; unidade++) {
      const sabores: Record<string, number> = {};
      const pegar = Math.min(COMBO_INFO[codigo].salgados, filaSabores.length);
      for (let i = 0; i < pegar; i++) {
        const sabor = filaSabores.shift() as string;
        sabores[sabor] = (sabores[sabor] ?? 0) + 1;
      }
      itens.push({ codigo, qtd: 1, sabores });
    }
  }
  for (const [codigo, qtd] of Object.entries(analise.avulsos)) {
    itens.push({ codigo, qtd });
  }
  for (const [codigo, qtd] of Object.entries(analise.bebidas)) {
    itens.push({ codigo, qtd });
  }
  return itens;
}

async function responderPedidoCatalogo(
  m: any,
  nomeCliente: string,
): Promise<{ resposta: string; historico: string; alertaDono?: string }> {
  const productItems: any[] = Array.isArray(m?.order?.product_items)
    ? m.order.product_items
    : [];
  const analise = analisarPedidoCatalogo(productItems);
  const linhas: string[] = [];
  for (const [codigo, qtd] of Object.entries(analise.combos)) {
    linhas.push(
      `${qtd}x Combo ${codigo.slice(5)} (${COMBO_INFO[codigo].salgados} salgados + ${
        Number(codigo.slice(5)) <= 5 ? "Pepsi 1L" : "Baré 1L"
      }) — ${brl(COMBO_INFO[codigo].preco * qtd)}`,
    );
  }
  for (const [codigo, qtd] of Object.entries(analise.avulsos)) {
    linhas.push(`${qtd}x ${SABOR_LABEL[codigo]} — ${brl(6 * qtd)}`);
  }
  for (const [codigo, qtd] of Object.entries(analise.bebidas)) {
    linhas.push(`${qtd}x ${SABOR_LABEL[codigo]} — ${brl(BEBIDA_PRECO[codigo] * qtd)}`);
  }
  if (analise.saboresEscolhidos > 0) {
    linhas.push(
      `Sabores escolhidos: ${
        Object.entries(analise.sabores)
          .map(([codigo, qtd]) => `${qtd} ${SABOR_LABEL[codigo]}`)
          .join(", ")
      }`,
    );
  }
  const resumo = linhas.join("\n");
  const historicoBase =
    `[PEDIDO DO CATALOGO WHATSAPP] ${resumo.replace(/\n/g, "; ")}. ` +
    `total_itens=${brl(analise.total)} ` +
    `itens_para_bloco=${JSON.stringify(itensParaBlocoCatalogo(analise))}` +
    (m?.order?.text ? ` texto_cliente=${String(m.order.text).slice(0, 200)}` : "");

  if (!productItems.length || analise.desconhecidos.length) {
    return {
      resposta:
        "Recebi seu pedido do catálogo 🍗 Um item eu não consegui confirmar aqui, já avisei o dono pra conferir com você por aqui.",
      historico: historicoBase,
      alertaDono:
        `⚠️ Delícia Coxi's — pedido do catálogo de ${nomeCliente || "cliente"} com item nao reconhecido (${analise.desconhecidos.join(", ") || "sem itens"}). Nao confirmei preco nem estoque; olha a conversa e monta pra ele.`,
    };
  }
  if (!supabase) throw new Error("banco indisponivel");
  const { data: produtos } = await supabase
    .from("produtos")
    .select("nome, disponivel, estoque, controla_estoque")
    .eq("ativo", true)
    .eq("is_combo", false);
  if (!produtos?.length) throw new Error("catalogo indisponivel");
  const faltas: string[] = [];
  for (const [codigo, qtd] of Object.entries(analise.necessidade)) {
    const produto = produtos.find((p: any) => CODIGO_NOME[codigo]?.test(p.nome));
    const estoque = Number(produto?.estoque ?? 0);
    if (!produto || produto.disponivel === false || estoque < qtd) {
      faltas.push(
        `${SABOR_LABEL[codigo]}: só tenho ${produto?.disponivel === false ? 0 : estoque} no delivery agora (você pediu ${qtd})`,
      );
    }
  }
  if (faltas.length) {
    return {
      resposta:
        `Recebi seu pedido do catálogo 🍗\n${resumo}\n\n${faltas.join("\n")}.\nMe fala como você quer ajustar ou trocar, que eu monto certinho pra você.`,
      historico: `${historicoBase} [estoque delivery insuficiente: ${faltas.join("; ")}]`,
    };
  }
  if (analise.salgadosCombo === 0 && analise.saboresEscolhidos > 0) {
    return {
      resposta:
        `Recebi seu pedido do catálogo 🍗\n${resumo}\n\nOs salgados sem valor são só a escolha dos sabores do combo. Você quer montar um combo com eles ou pedir os salgados avulsos?`,
      historico: historicoBase,
    };
  }
  if (analise.saboresEscolhidos > analise.salgadosCombo) {
    return {
      resposta:
        `Recebi seu pedido do catálogo 🍗\n${resumo}\n\nOs sabores escolhidos (${analise.saboresEscolhidos}) passaram da quantidade do combo (${analise.salgadosCombo}). Me manda os sabores de novo na quantidade certinha?`,
      historico: historicoBase,
    };
  }
  if (analise.totalSalgadosValor < 21) {
    return {
      resposta:
        `Recebi seu pedido do catálogo 🍗\n${resumo}\n\nPedido mínimo: 3 salgados ou combo. Obs: 3 salgados fica R$ 21,00, mas pedindo acima de 4 salgados fica valor normal R$ 6,00 a unidade.\nQuais salgados você quer acrescentar?`,
      historico: historicoBase,
    };
  }
  const faltamSabores = analise.salgadosCombo - analise.saboresEscolhidos;
  if (faltamSabores > 0) {
    return {
      resposta:
        `Recebi seu pedido do catálogo 🍗\n${resumo}\nTotal dos itens: ${brl(analise.total)}\n\nFaltam ${faltamSabores} sabor(es) do combo. Quais vão ser?\n\nCoxinha de frango\n\nRisole queijo e presunto\n\nEnroladinho salsicha\n\nApolo\n\nSalgado de carne`,
      historico: `${historicoBase} faltam_sabores=${faltamSabores} [estoque delivery conferido]`,
    };
  }
  return {
    resposta:
      `Recebi seu pedido do catálogo 🍗\n${resumo}\nTotal dos itens: ${brl(analise.total)}\n\nMe passa o endereço de entrega (rua, número, bairro e referência)?`,
    historico: `${historicoBase} [estoque delivery conferido]`,
  };
}

// Etapa 5/6: comandos do dono de estoque e fechamento de caixa.
const SABOR_REGEX: Record<string, RegExp> = {
  coxinha: /coxinha/i,
  risole: /risole/i,
  enroladinho: /enroladinho/i,
  apolo: /apolo/i,
  carne: /carne/i,
};

async function estoqueTexto(): Promise<string> {
  if (!supabase) return "Banco indisponivel.";
  // Estoque separado (dono 2026-12-14): delivery e lanchonete, sem misturar.
  let { data, error } = await supabase
    .from("produtos")
    .select(
      "nome, estoque, disponivel, estoque_lanchonete, disponivel_lanchonete, is_combo, controla_estoque",
    )
    .eq("ativo", true)
    .eq("is_combo", false)
    .order("nome");
  if (error || !data) {
    const r = await supabase
      .from("produtos")
      .select("nome, estoque, disponivel, is_combo, controla_estoque")
      .eq("ativo", true)
      .eq("is_combo", false)
      .order("nome");
    data = r.data as any;
  }
  if (!data?.length) return "Sem produtos no banco.";
  const salgados = (data as any[]).filter((p) =>
    /coxinha|risole|enroladinho|apolo|carne/i.test(p.nome)
  );
  const bebidas = (data as any[]).filter((p) =>
    !/coxinha|risole|enroladinho|apolo|carne/i.test(p.nome)
  );
  const temLanch = salgados.some((p) => p.estoque_lanchonete != null);
  const linhasD = salgados.map((p) =>
      `• ${p.nome}: ${p.estoque}${p.disponivel ? "" : " (indisponivel)"}`
    );
  bebidas.forEach((p) =>
    linhasD.push(
      `• ${p.nome}: ${p.controla_estoque ? p.estoque : "sem controle"}${p.disponivel ? "" : " (indisponivel)"}`,
    )
  );
  let texto = `📦 Estoque DELIVERY:\n${linhasD.join("\n")}`;
  if (temLanch) {
    const linhasL = salgados.map((p) =>
      `• ${p.nome}: ${p.estoque_lanchonete}${p.disponivel_lanchonete ? "" : " (indisponivel)"}`
    );
    texto += `\n\n📦 Estoque LANCHONETE:\n${linhasL.join("\n")}`;
  }
  return texto;
}

async function ajustarEstoqueDono(
  sabor: string,
  delta: number,
  canalTexto = "",
): Promise<string> {
  if (!supabase) return "Banco indisponivel.";
  // Separado sem misturar: "lanchonete/encomenda" no comando vai pra
  // lanchonete; resto (inclusive carne) e delivery.
  const canal = /lanchonete|encomenda/.test(canalTexto)
    ? "lanchonete"
    : "delivery";
  let { data: produtos, error } = await supabase
    .from("produtos")
    .select("id, nome, estoque, estoque_lanchonete")
    .eq("ativo", true)
    .eq("is_combo", false);
  if (error || !produtos) {
    const r = await supabase
      .from("produtos")
      .select("id, nome, estoque")
      .eq("ativo", true)
      .eq("is_combo", false);
    produtos = r.data as any;
  }
  const produto = (produtos ?? []).find((p: any) =>
    SABOR_REGEX[sabor]?.test(p.nome)
  );
  if (!produto) return `Nao achei ${sabor} no estoque.`;
  const temColL = (produto as any).estoque_lanchonete != null;
  if (canal === "lanchonete" && temColL) {
    const novo = Math.max(
      0,
      Number((produto as any).estoque_lanchonete) + delta,
    );
    await supabase.from("produtos")
      .update({ estoque_lanchonete: novo, disponivel_lanchonete: novo > 0 })
      .eq("id", produto.id);
    return delta >= 0
      ? `✅ Produção registrada (lanchonete): +${delta} ${produto.nome}. Estoque da lanchonete agora: ${novo}.`
      : `✅ Perda registrada (lanchonete): ${delta} ${produto.nome}. Estoque da lanchonete agora: ${novo}.`;
  }
  const novo = Math.max(0, Number(produto.estoque) + delta);
  await supabase.from("produtos")
    .update({ estoque: novo, disponivel: novo > 0 })
    .eq("id", produto.id);
  const aviso = canal === "lanchonete"
    ? " (estoque separado da lanchonete ainda nao ligado no banco; gravei no estoque geral por enquanto)"
    : "";
  return delta >= 0
    ? `✅ Produção registrada (${canal}): +${delta} ${produto.nome}. Estoque agora: ${novo}.${aviso}`
    : `✅ Perda registrada (${canal}): ${delta} ${produto.nome}. Estoque agora: ${novo}.${aviso}`;
}

// Alerta de estoque baixo: 1 vez por dia, quando algum salgado esta
// acabando (5 ou menos) com a loja aberta.
async function alertaEstoqueBaixo(aberta: boolean | null) {
  if (!supabase || aberta !== true) return;
  const hoje = dataLocalLoja(new Date());
  const { data: ja } = await supabase
    .from("whatsapp_eventos")
    .select("id")
    .eq("message_id", `alerta-estoque-${hoje}`)
    .maybeSingle();
  if (ja) return;
  const { data: produtos } = await supabase
    .from("produtos")
    .select("nome, estoque")
    .eq("ativo", true)
    .eq("is_combo", false)
    .eq("controla_estoque", true);
  const baixos = (produtos ?? []).filter((p: any) =>
    /coxinha|risole|enroladinho|apolo|carne/i.test(p.nome) &&
    Number(p.estoque) <= 5
  );
  if (!baixos.length) return;
  await supabase.from("whatsapp_eventos").insert({
    message_id: `alerta-estoque-${hoje}`,
    telefone: OWNER_NUMBER,
    tipo_mensagem: "sistema",
    texto: "alerta de estoque baixo",
    payload: {},
    erro: "alerta_estoque",
  });
  await alertOwner(
    `⚠️ Delícia Coxi's — estoque baixo no DELIVERY: ${
      baixos.map((p: any) => `${p.nome} (${p.estoque})`).join(", ")
    }. Produz mais ou me avisa: "produzi 30 coxinha".`,
  );
}

// Etapa 6: fechamento de caixa do dia (comando "fechamento").
async function fechamentoHoje(): Promise<string> {
  if (!supabase) return "Banco indisponivel.";
  const shifted = new Date(Date.now() - 4 * 60 * 60 * 1000);
  const inicio = new Date(Date.UTC(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth(),
    shifted.getUTCDate(),
    4,
    0,
    0,
  )).toISOString();
  const { data: pedidos } = await supabase
    .from("pedidos")
    .select("numero, tipo, total, valor_pago, forma_pagamento, status")
    .gte("created_at", inicio)
    .neq("status", "cancelado");
  const lista = pedidos ?? [];
  const delivery = lista.filter((p: any) => p.tipo === "pedido");
  const encomendas = lista.filter((p: any) => p.tipo === "encomenda");
  const soma = (arr: any[], campo: string) =>
    arr.reduce((a, p) => a + Number(p[campo] ?? 0), 0);
  const vendido = soma(lista, "total");
  const recebido = soma(lista, "valor_pago");
  const { data: pagamentos } = await supabase
    .from("pagamentos")
    .select("valor, forma")
    .gte("created_at", inicio);
  const porForma = (forma: string) =>
    (pagamentos ?? []).filter((p: any) => p.forma === forma)
      .reduce((a: number, p: any) => a + Number(p.valor), 0);
  const pendentes = lista.filter((p: any) =>
    Number(p.total) - Number(p.valor_pago) > 0.01
  );
  return [
    `🧾 Fechamento de hoje — Delícia Coxi's`,
    `Delivery: ${delivery.length} pedidos, ${brl(soma(delivery, "total"))}`,
    `Encomendas: ${encomendas.length}, ${brl(soma(encomendas, "total"))}`,
    `Vendido no dia: ${brl(vendido)}`,
    `Recebido: ${brl(recebido)} (Pix ${brl(porForma("pix"))}, dinheiro ${
      brl(porForma("dinheiro"))
    })`,
    `Pendente de hoje: ${brl(vendido - recebido)}${
      pendentes.length
        ? ` (${pendentes.map((p: any) => "#" + p.numero).join(", ")})`
        : ""
    }`,
  ].join("\n");
}

// Consulta do dono: quem esta devendo (encomendas pendentes).
async function pendentesTexto(): Promise<string> {
  if (!supabase) return "Banco indisponivel.";
  const { data } = await supabase
    .from("pedidos")
    .select("numero, cliente_nome, total, valor_pago, status")
    .eq("tipo", "encomenda")
    .neq("status", "cancelado")
    .order("numero", { ascending: true })
    .limit(100);
  const devendo = (data ?? []).filter((p: any) =>
    Number(p.total) - Number(p.valor_pago) > 0.01
  );
  if (!devendo.length) return "✅ Nenhuma encomenda pendente. Tudo pago!";
  const linhas = devendo.map((p: any) =>
    `• #${p.numero} ${p.cliente_nome ?? ""}: falta ${
      brl(Number(p.total) - Number(p.valor_pago))
    } de ${brl(Number(p.total))}`
  );
  const totalFalta = devendo.reduce(
    (a: number, p: any) => a + Number(p.total) - Number(p.valor_pago),
    0,
  );
  return `🧾 Encomendas pendentes:\n${linhas.join("\n")}\nTotal pendente: ${brl(totalFalta)}`;
}

// Consulta do dono: pedidos e encomendas de hoje.
async function pedidosHojeTexto(): Promise<string> {
  if (!supabase) return "Banco indisponivel.";
  const shifted = new Date(Date.now() - 4 * 60 * 60 * 1000);
  const inicio = new Date(Date.UTC(
    shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate(), 4, 0, 0,
  )).toISOString();
  const { data } = await supabase
    .from("pedidos")
    .select("numero, tipo, cliente_nome, total, valor_pago, forma_pagamento, status")
    .gte("created_at", inicio)
    .neq("status", "cancelado")
    .order("numero", { ascending: true });
  if (!data?.length) return "Hoje ainda nao entrou pedido nem encomenda.";
  const linhas = data.map((p: any) =>
    `• #${p.numero} ${p.tipo === "encomenda" ? "encomenda" : "delivery"} ${
      p.cliente_nome ?? ""
    }: ${brl(Number(p.total))}, ${p.forma_pagamento ?? ""}, ${p.status}${
      Number(p.total) - Number(p.valor_pago) > 0.01
        ? `, falta ${brl(Number(p.total) - Number(p.valor_pago))}`
        : ", pago"
    }`
  );
  return `🛎️ Hoje:\n${linhas.join("\n")}`;
}

// Cerebro: comando do dono em linguagem livre que as regras nao
// reconheceram vai pra IA traduzir pra um comando conhecido, e quem
// executa e o codigo validado (a IA nao mexe no banco direto).
async function traduzirComandoDono(text: string): Promise<string | null> {
  if (!GEMINI_API_KEY) return null;
  const prompt = [
    "Voce traduz comandos do dono da Delicia Coxi's (salgados delivery e encomendas de lanchonete) para UM comando canonico da lista. Responda SOMENTE o comando canonico, sem explicacao. Se nao for nenhum, responda: DESCONHECIDO",
    "Comandos canonicos:",
    "- estoque",
    "- fechamento",
    "- pendentes (quem esta devendo / encomendas pendentes)",
    "- pedidos de hoje",
    "- resumo do dia",
    "- relatorio da semana",
    "- relatorio do mes",
    "- pedido NUMERO (consultar um pedido pelo numero)",
    "- faturamento (acumulado do ano e referencia do teto MEI)",
    "- gastei VALOR de DESCRICAO (registrar despesa, ex: gastei 50 de oleo)",
    "- lucro (faturamento, despesas e lucro estimado do mes)",
    "- previsao (previsao de faturamento e producao sugerida)",
    "- custo de produzir SALGADO (ficha tecnica, ex: quanto custa produzir uma coxinha)",
    "- hoje nao vamos abrir",
    "- vamos abrir",
    "- liga a ia",
    "- desliga a ia",
    "- produzi N sabor (sabor: coxinha, risole, enroladinho, apolo, carne; estoque separado: com a palavra lanchonete/encomenda vai pro estoque da lanchonete, senao delivery, inclusive carne)",
    "- perdi N sabor (mesma regra de canal do produzi)",
    "- monta pedido CLIENTE, N sabor, N sabor, pagamento pix|dinheiro|pendente (CLIENTE: Jeferson padaria, Pamonharia ou Fatinha; encomenda de lanchonete)",
    "- no pedido do CLIENTE atualiza pagamento pix|dinheiro|pendente",
    "- manda foto do pedido do CLIENTE pra ela (CLIENTE: Jeferson padaria, Pamonharia ou Fatinha)",
    "- avisa CLIENTE que o pedido esta fritando (tambem: esta pronto, saiu para entrega, foi entregue, foi confirmado; CLIENTE: Jeferson padaria, Pamonharia ou Fatinha)",
    "- coloca taxa de VALOR no pedido do CLIENTE (ex: coloca taxa de 7 no pedido da Pamonharia; 'nesse pedido' e a encomenda mais recente dela; sem valor, DESCONHECIDO)",
    "IMPORTANTE: 'monta pedido do CLIENTE, N sabor, pagamento pendente' e encomenda NOVA (monta pedido), NUNCA atualizacao de pagamento.",
    "Entenda erros de portugues, abreviacoes e numeros por extenso (dez = 10). Nao invente quantidade, sabor, cliente nem pagamento que ele nao disse: se faltar dado essencial, responda DESCONHECIDO.",
    `Comando do dono: "${text}"`,
  ].join("\n");
  try {
    const response = await geminiFetch("generateContent", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": GEMINI_API_KEY,
        },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: 120 },
        }),
      },
    );
    const result: any = await response.json().catch(() => ({}));
    if (!response.ok) return null;
    const parts = result?.candidates?.[0]?.content?.parts ?? [];
    const out = parts.map((p: any) => String(p.text ?? "")).join("").trim();
    if (!out || /DESCONHECIDO/i.test(out)) return null;
    return out.split("\n")[0].trim();
  } catch {
    return null;
  }
}

// Relatorio do periodo (semana/mes) e resumo inteligente do dia.
async function relatorioTexto(dias: number, rotulo: string): Promise<string> {
  if (!supabase) return "Banco indisponivel.";
  const desde = new Date(Date.now() - dias * 24 * 60 * 60 * 1000).toISOString();
  const { data: pedidos } = await supabase
    .from("pedidos")
    .select("id, tipo, total, valor_pago, status")
    .gte("created_at", desde)
    .neq("status", "cancelado");
  const lista = pedidos ?? [];
  const soma = (arr: any[], campo: string) =>
    arr.reduce((a, p) => a + Number(p[campo] ?? 0), 0);
  const delivery = lista.filter((p: any) => p.tipo === "pedido");
  const encomendas = lista.filter((p: any) => p.tipo === "encomenda");
  const { data: pagamentos } = await supabase
    .from("pagamentos")
    .select("valor, forma")
    .gte("created_at", desde);
  const porForma = (forma: string) =>
    (pagamentos ?? []).filter((p: any) => p.forma === forma)
      .reduce((a: number, p: any) => a + Number(p.valor), 0);
  let maisVendidos = "";
  if (lista.length) {
    const { data: itens } = await supabase
      .from("pedido_itens")
      .select("nome, quantidade, pedido_id")
      .in("pedido_id", lista.map((p: any) => p.id).slice(0, 500));
    const mapa: Record<string, number> = {};
    for (const i of itens ?? []) {
      if (/componente/i.test(i.nome)) continue;
      mapa[i.nome] = (mapa[i.nome] ?? 0) + Number(i.quantidade);
    }
    const top = Object.entries(mapa).sort((a, b) => b[1] - a[1]).slice(0, 3);
    if (top.length) {
      maisVendidos = `\nMais vendidos: ${top.map(([n, q]) => `${n} (${q})`).join(", ")}`;
    }
  }
  return [
    `📊 Relatório — ${rotulo}`,
    `Delivery: ${delivery.length} pedidos, ${brl(soma(delivery, "total"))}`,
    `Encomendas: ${encomendas.length}, ${brl(soma(encomendas, "total"))}`,
    `Vendido: ${brl(soma(lista, "total"))}`,
    `Recebido: Pix ${brl(porForma("pix"))}, dinheiro ${brl(porForma("dinheiro"))}`,
    `Pendente no período: ${brl(soma(lista, "total") - soma(lista, "valor_pago"))}`,
  ].join("\n") + maisVendidos;
}

async function resumoDiaTexto(): Promise<string> {
  const fechamento = await fechamentoHoje();
  const relatorio = await relatorioTexto(1, "hoje");
  const estoque = await estoqueTexto();
  return `${fechamento}\n\n${relatorio}\n\n${estoque}`;
}

// Consulta do dono: pedido por numero.
async function pedidoNumeroTexto(numero: number): Promise<string> {
  if (!supabase) return "Banco indisponivel.";
  const { data: p } = await supabase
    .from("pedidos")
    .select("id, numero, tipo, cliente_nome, telefone, total, valor_pago, forma_pagamento, status, modalidade")
    .eq("numero", numero)
    .maybeSingle();
  if (!p) return `Não achei o pedido #${numero}.`;
  const { data: itens } = await supabase
    .from("pedido_itens")
    .select("nome, quantidade")
    .eq("pedido_id", p.id);
  const linhas = (itens ?? [])
    .filter((i: any) => !/componente/i.test(i.nome))
    .map((i: any) => `• ${i.quantidade}x ${i.nome}`);
  const falta = Number(p.total) - Number(p.valor_pago);
  return [
    `🛎️ ${p.tipo === "encomenda" ? "Encomenda" : "Pedido"} #${p.numero} — ${p.cliente_nome ?? ""} (${p.telefone ?? ""})`,
    ...linhas,
    `Total: ${brl(Number(p.total))} | Pago: ${brl(Number(p.valor_pago))} | Falta: ${brl(Math.max(0, falta))}`,
    `Pagamento: ${p.forma_pagamento ?? ""} | Status: ${p.status} | ${p.modalidade ?? ""}`,
  ].join("\n");
}

// Controle de faturamento e limite (ele ainda nao tem MEI).
async function faturamentoTexto(): Promise<string> {
  if (!supabase) return "Banco indisponivel.";
  const agora = new Date(Date.now() - 4 * 60 * 60 * 1000);
  const ano = agora.getUTCFullYear();
  const mes = agora.getUTCMonth();
  const { data: pedidos } = await supabase
    .from("pedidos")
    .select("total, created_at")
    .gte("created_at", `${ano}-01-01T04:00:00Z`)
    .neq("status", "cancelado");
  const lista = pedidos ?? [];
  const doMes = lista.filter((p: any) =>
    new Date(new Date(p.created_at).getTime() - 4 * 60 * 60 * 1000)
      .getUTCMonth() === mes
  );
  const soma = (arr: any[]) => arr.reduce((a, p) => a + Number(p.total), 0);
  const anoTotal = soma(lista);
  const limites: Record<number, number> = { 2026: 81000, 2027: 110000 };
  const limite = limites[ano] ?? 140000;
  const pct = limite ? (anoTotal / limite) * 100 : 0;
  const meses = mes + 1;
  const media = anoTotal / meses;
  const projecao = media * 12;
  return [
    `💰 Faturamento registrado no sistema`,
    `Este mês: ${brl(soma(doMes))}`,
    `Acumulado em ${ano}: ${brl(anoTotal)}`,
    `Referência do teto MEI ${ano}: ${brl(limite)} — você está em ${pct.toFixed(1)}% dele (faltam ${brl(Math.max(0, limite - anoTotal))})`,
    `Média mensal: ${brl(media)} | nesse ritmo, ano fecha em ~${brl(projecao)}`,
    `Você ainda não tem MEI: esse teto é só referência de controle, não é limite legal pra você hoje. Quando abrir o MEI, me avisa que ativo o acompanhamento oficial.`,
    `Fonte dos limites: LC 238/2026 (2026 R$ 81 mil, 2027 R$ 110 mil, 2028 R$ 140 mil).`,
  ].join("\n");
}

// Despesas e lucro estimado (despesa nao reduz faturamento bruto).
async function registrarDespesa(texto: string): Promise<string | null> {
  const m = texto.match(/(?:gastei|despesa|comprei|paguei)\s+(?:r\$\s*)?(\d+(?:[.,]\d{1,2})?)\s*(?:reais)?\s*(?:de|com|em|no|na)?\s*(.*)/);
  if (!m) return null;
  const valor = Number(m[1].replace(",", "."));
  const descricao = (m[2] || "despesa").trim() || "despesa";
  if (!valor || valor <= 0) return null;
  const cats: Record<string, string[]> = {
    ingredientes: ["frango", "carne", "queijo", "presunto", "farinha", "ingrediente", "salsicha", "ovo"],
    oleo: ["oleo"],
    gas: ["gas", "botijao"],
    embalagens: ["embalagem", "sacola", "caixa", "papel"],
    energia: ["energia", "luz"],
    transporte: ["gasolina", "combustivel", "transporte", "moto"],
  };
  let categoria = "outras";
  for (const [cat, palavras] of Object.entries(cats)) {
    if (palavras.some((p) => descricao.includes(p))) categoria = cat;
  }
  const { error } = await supabase.from("despesas")
    .insert({ descricao, categoria, valor });
  if (error) return `Não consegui registrar a despesa: ${error.message}`;
  return `✅ Despesa registrada: ${brl(valor)} — ${descricao} (${categoria}).`;
}

async function lucroTexto(): Promise<string> {
  if (!supabase) return "Banco indisponivel.";
  const agora = new Date(Date.now() - 4 * 60 * 60 * 1000);
  const inicioMes = `${agora.getUTCFullYear()}-${String(agora.getUTCMonth() + 1).padStart(2, "0")}-01T04:00:00Z`;
  const { data: pedidos } = await supabase.from("pedidos")
    .select("total").gte("created_at", inicioMes).neq("status", "cancelado");
  const { data: despesas } = await supabase.from("despesas")
    .select("valor, categoria").gte("created_at", inicioMes);
  const faturamento = (pedidos ?? []).reduce((a: number, p: any) => a + Number(p.total), 0);
  const gasto = (despesas ?? []).reduce((a: number, d: any) => a + Number(d.valor), 0);
  const porCat: Record<string, number> = {};
  for (const d of despesas ?? []) porCat[d.categoria] = (porCat[d.categoria] ?? 0) + Number(d.valor);
  const linhas = Object.entries(porCat).sort((a, b) => b[1] - a[1])
    .map(([c, v]) => `• ${c}: ${brl(v)}`);
  return [
    `📈 Financeiro do mês`,
    `Faturamento bruto: ${brl(faturamento)}`,
    `Despesas: ${brl(gasto)}`,
    ...linhas,
    `Lucro estimado: ${brl(faturamento - gasto)}`,
    `(Despesa não reduz o faturamento bruto do limite.)`,
  ].join("\n");
}

// Previsao de faturamento e sugestao de producao pelo historico real.
async function previsaoTexto(): Promise<string> {
  if (!supabase) return "Banco indisponivel.";
  const desde30 = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const { data: pedidos } = await supabase.from("pedidos")
    .select("id, total, created_at").gte("created_at", desde30)
    .neq("status", "cancelado");
  const lista = pedidos ?? [];
  const total30 = lista.reduce((a: number, p: any) => a + Number(p.total), 0);
  const diasComVenda = new Set(lista.map((p: any) =>
    new Date(new Date(p.created_at).getTime() - 4 * 60 * 60 * 1000)
      .toISOString().slice(0, 10)
  )).size || 1;
  const mediaDia = total30 / diasComVenda;
  let producao = "";
  const desde7 = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const { data: recentes } = await supabase.from("pedidos")
    .select("id").gte("created_at", desde7).neq("status", "cancelado");
  if (recentes?.length) {
    const { data: itens } = await supabase.from("pedido_itens")
      .select("nome, quantidade")
      .in("pedido_id", recentes.map((p: any) => p.id).slice(0, 500));
    const mapa: Record<string, number> = {};
    for (const i of itens ?? []) {
      if (/componente|combo|especial|pepsi|bare|coca/i.test(i.nome)) continue;
      mapa[i.nome] = (mapa[i.nome] ?? 0) + Number(i.quantidade);
    }
    const linhas = Object.entries(mapa).sort((a, b) => b[1] - a[1])
      .map(([n, q]) => `• ${n}: ~${Math.ceil(q / 7)}/dia`);
    if (linhas.length) producao = `\nProdução sugerida pelo giro (7 dias):\n${linhas.join("\n")}`;
  }
  return [
    `🔮 Previsão pelo histórico real`,
    `Últimos 30 dias: ${brl(total30)} em ${diasComVenda} dias com venda`,
    `Média por dia de venda: ${brl(mediaDia)}`,
    `Projeção do mês (~26 dias de venda): ${brl(mediaDia * 26)}`,
  ].join("\n") + producao;
}

// Custo de producao pela ficha tecnica real.
async function custoProducaoTexto(texto: string): Promise<string> {
  if (!supabase) return "Banco indisponivel.";
  const { data: fichas } = await supabase.from("fichas_tecnicas")
    .select("*").order("nome");
  if (!fichas?.length) {
    return "Nenhuma ficha técnica cadastrada ainda. Cadastra em Ajustes → Fichas Técnicas no aplicativo, com os custos reais, que eu passo a responder o custo de cada salgado.";
  }
  const alvo = fichas.find((f: any) =>
    texto.includes(String(f.nome).toLowerCase().split(" ")[0])
  ) ?? fichas[0];
  const { data: ings } = await supabase.from("ficha_tecnica_ingredientes")
    .select("*").eq("ficha_id", alvo.id);
  const custoIng = (i: any) =>
    Number(i.qtd_embalagem) > 0
      ? Number(i.preco_embalagem) / Number(i.qtd_embalagem) * Number(i.quantidade)
      : 0;
  const total = (ings ?? []).reduce((a: number, i: any) => a + custoIng(i), 0);
  const unit = Number(alvo.rendimento) > 0 ? total / Number(alvo.rendimento) : 0;
  const qtdMatch = texto.match(/(\d+)\s*(unidades|salgados|coxinhas)?/);
  const qtd = qtdMatch ? Number(qtdMatch[1]) : 100;
  const linhas = (ings ?? []).map((i: any) =>
    `• ${i.nome}: ${brl(custoIng(i))}`
  );
  return [
    `🧾 ${alvo.nome} — custo pela ficha técnica`,
    ...linhas,
    `Custo da receita (${alvo.rendimento} un.): ${brl(total)}`,
    `Custo por unidade: ${brl(unit)}`,
    `Produzir ${qtd}: ${brl(unit * qtd)}`,
    `Margem delivery (${brl(Number(alvo.preco_delivery))}): ${Number(alvo.preco_delivery) > 0 ? ((Number(alvo.preco_delivery) - unit) / Number(alvo.preco_delivery) * 100).toFixed(1) : 0}%`,
    `Margem lanchonete (${brl(Number(alvo.preco_lanchonete))}): ${Number(alvo.preco_lanchonete) > 0 ? ((Number(alvo.preco_lanchonete) - unit) / Number(alvo.preco_lanchonete) * 100).toFixed(1) : 0}%`,
  ].join("\n");
}

// Encomenda de lanchonete avisada pelo dono: "15 coxinha e 10 apolo pra
// Pamonharia, pagamento depois". Domingo e so encomenda (sem delivery);
// quem avisa e o dono, a atendente registra no painel a R$ 4,00 o salgado,
// separado do delivery de R$ 6,00.
const LANCHONETES: Record<string, { nome: string; telefone: string }> = {
  pamonharia: { nome: "Pamonharia", telefone: "559584204589" },
  fatinha: { nome: "Fatinha Lanches", telefone: "559591512835" },
  jeferson: { nome: "Padaria Deus é Fiel", telefone: "559591473691" },
  padaria: { nome: "Padaria Deus é Fiel", telefone: "559591473691" },
};

async function registrarEncomendaDono(t: string): Promise<string | null> {
  if (!supabase) return null;
  const cliKey = Object.keys(LANCHONETES).find((k) => t.includes(k));
  if (!cliKey) return null;
  const sabores: Record<string, number> = {};
  const re = /(\d+)\s*(coxinha|risole|enroladinho|apolo|carne)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(t)) !== null) {
    sabores[m[2]] = (sabores[m[2]] ?? 0) + Number(m[1]);
  }
  const qtdTotal = Object.values(sabores).reduce((a, q) => a + q, 0);
  const pareceEncomenda = /encomenda|monta|montar|registra|salgados? pra|pra (a )?(pamonharia|fatinha|jeferson|padaria)/.test(t);
  if (!pareceEncomenda && qtdTotal === 0) return null;
  const cli = LANCHONETES[cliKey];
  if (qtdTotal === 0) {
    return `Pra registrar a encomenda da ${cli.nome}, me manda os sabores assim: "15 coxinha e 10 apolo pra ${cli.nome}, pagamento depois".`;
  }
  const pago = /\bpago\b|\bpagou\b|ja pagou/.test(t);
  const forma = /pix/.test(t)
    ? "pix"
    : /dinheiro/.test(t)
    ? "dinheiro"
    : "fiado";
  const total = qtdTotal * 4;
  const { data: cliente } = await supabase
    .from("clientes")
    .select("id, nome")
    .eq("telefone_digitos", cli.telefone)
    .maybeSingle();
  // Trava de duplicata: mesma encomenda (cliente, total e itens exatos)
  // ja registrada hoje nao entra de novo (ex.: comando repetido no echo).
  const deslocado = new Date(Date.now() - 4 * 60 * 60 * 1000);
  const inicioDia = new Date(Date.UTC(
    deslocado.getUTCFullYear(), deslocado.getUTCMonth(), deslocado.getUTCDate(), 4, 0, 0,
  )).toISOString();
  const { data: deHoje } = await supabase
    .from("pedidos")
    .select("id, numero")
    .eq("tipo", "encomenda")
    .eq("telefone", cli.telefone)
    .eq("total", total)
    .gte("created_at", inicioDia)
    .neq("status", "cancelado");
  for (const existente of deHoje ?? []) {
    const { data: itensExistentes } = await supabase
      .from("pedido_itens")
      .select("nome, quantidade")
      .eq("pedido_id", existente.id);
    const mapa: Record<string, number> = {};
    for (const i of itensExistentes ?? []) {
      const sabor = Object.keys(SABOR_REGEX).find((k) => SABOR_REGEX[k].test(i.nome));
      if (sabor) mapa[sabor] = (mapa[sabor] ?? 0) + Number(i.quantidade);
    }
    const igual = Object.keys(sabores).length === Object.keys(mapa).length &&
      Object.entries(sabores).every(([k, q]) => mapa[k] === q);
    if (igual) {
      return `✅ Essa encomenda ja esta registrada: #${existente.numero}, ${cli.nome}, ${qtdTotal} salgados, total ${brl(total)}. Nao dupliquei.`;
    }
  }
  // Regra do dono: se faltar estoque pra encomenda, aumenta antes.
  // Estoque separado: encomenda garante SO no estoque da lanchonete,
  // sem tocar no delivery (fallback antigo so se a coluna nao existe).
  let { data: produtosEstoque, error: errEst } = await supabase
    .from("produtos")
    .select("id, nome, estoque, estoque_lanchonete, controla_estoque")
    .eq("ativo", true)
    .eq("is_combo", false);
  if (errEst || !produtosEstoque) {
    const r = await supabase
      .from("produtos")
      .select("id, nome, estoque, controla_estoque")
      .eq("ativo", true)
      .eq("is_combo", false);
    produtosEstoque = r.data as any;
  }
  for (const [sabor, q] of Object.entries(sabores)) {
    const prod = (produtosEstoque ?? []).find((x: any) => SABOR_REGEX[sabor]?.test(x.nome));
    if (!prod?.controla_estoque) continue;
    if ((prod as any).estoque_lanchonete != null) {
      if (Number((prod as any).estoque_lanchonete) < q) {
        await supabase.from("produtos")
          .update({ estoque_lanchonete: q, disponivel_lanchonete: true })
          .eq("id", prod.id);
      }
    } else if (Number(prod.estoque) < q) {
      await supabase.from("produtos")
        .update({ estoque: q, disponivel: true })
        .eq("id", prod.id);
    }
  }
  const { data: pedido, error } = await supabase
    .from("pedidos")
    .insert({
      tipo: "encomenda",
      origem: "admin",
      canal_origem: "whatsapp",
      cliente_id: cliente?.id ?? null,
      cliente_nome: cliente?.nome ?? cli.nome,
      telefone: cli.telefone,
      modalidade: "retirada",
      subtotal: total,
      total,
      valor_pago: pago && forma !== "fiado" ? total : 0,
      forma_pagamento: forma,
      status: "aguardando",
      observacoes: "Encomenda registrada pelo dono via WhatsApp.",
    })
    .select("id, numero")
    .single();
  if (error || !pedido) {
    return `Não consegui registrar a encomenda da ${cli.nome}: ${error?.message ?? "erro no banco"}.`;
  }
  const { data: produtos } = await supabase
    .from("produtos")
    .select("id, nome")
    .eq("ativo", true)
    .eq("is_combo", false);
  const itens = Object.entries(sabores).map(([sabor, q]) => {
    const p = (produtos ?? []).find((x: any) => SABOR_REGEX[sabor]?.test(x.nome));
    return {
      pedido_id: pedido.id,
      produto_id: p?.id ?? null,
      nome: p?.nome ?? sabor,
      quantidade: q,
      preco_unitario: 4,
      subtotal: q * 4,
    };
  });
  await supabase.from("pedido_itens").insert(itens);
  if (pago && forma !== "fiado") {
    await supabase.from("pagamentos").insert({
      pedido_id: pedido.id,
      cliente_id: cliente?.id ?? null,
      valor: total,
      forma,
      tipo: "recebimento",
    });
  }
  const resumo = Object.entries(sabores).map(([s, q]) => `${q} ${s}`).join(", ");
  return `✅ Encomenda #${pedido.numero} registrada: ${cli.nome}, ${resumo} (${qtdTotal} salgados), total ${brl(total)}, ${
    pago && forma !== "fiado"
      ? `pago no ${forma}`
      : forma === "fiado"
      ? "pagamento depois (pendente)"
      : `pagamento ${forma} pendente`
  }. Já está no painel.`;
}

// Atualizar pagamento da encomenda mais recente da lanchonete:
// "no pedido da Fatinha atualiza pagamento Pix" (comando do dono).
async function atualizarPagamentoDono(t: string): Promise<string | null> {
  if (!supabase) return null;
  // "monta pedido da Pamonharia, 10 coxinha, pagamento pendente" e
  // encomenda NOVA, nao atualizacao da anterior (erro 2026-12-12 16:19,
  // mexeu na #395). Com monta/registra ou itens com quantidade, quem
  // trata e registrarEncomendaDono.
  if (/monta|montar|registra|registrar|nova encomenda|novo pedido/.test(t)) return null;
  if (/\d+\s*(coxinha|risole|enroladinho|apolo|carne)/.test(t)) return null;
  if (!/atualiza|atualizar|baixa|pagou|pagamento/.test(t)) return null;
  const cliKey = Object.keys(LANCHONETES).find((k) => t.includes(k));
  if (!cliKey) return null;
  const forma = /pix/.test(t)
    ? "pix"
    : /dinheiro/.test(t)
    ? "dinheiro"
    : /pendente|fiado|depois/.test(t)
    ? "fiado"
    : null;
  if (!forma) return null;
  const cli = LANCHONETES[cliKey];
  // Baixa (pix/dinheiro): regra do dono, quitar a pendente MAIS ANTIGA
  // primeiro. Voltar pra pendente/fiado: a mais recente.
  let consulta = supabase
    .from("pedidos")
    .select("id, numero, total, valor_pago, forma_pagamento, status, cliente_id")
    .eq("tipo", "encomenda")
    .eq("telefone", cli.telefone)
    .neq("status", "cancelado");
  if (forma !== "fiado") {
    consulta = consulta.order("numero", { ascending: true });
  } else {
    consulta = consulta.order("numero", { ascending: false });
  }
  const { data: candidatas } = await consulta.limit(20);
  const pedido = forma !== "fiado"
    ? ((candidatas ?? []).find((x: any) =>
        Number(x.total) - Number(x.valor_pago ?? 0) > 0.01) ??
      (candidatas ?? [])[(candidatas ?? []).length - 1] ?? null)
    : ((candidatas ?? [])[0] ?? null);
  if (!pedido) return `Não achei encomenda da ${cli.nome} no painel.`;
  const total = Number(pedido.total);
  const pagoAntes = Number(pedido.valor_pago ?? 0);
  if (forma !== "fiado" && pagoAntes >= total &&
    pedido.forma_pagamento === forma) {
    return `✅ A encomenda #${pedido.numero} da ${cli.nome} já está paga no ${forma}: ${brl(total)}. Nada mudou.`;
  }
  const novoPago = forma === "fiado" ? 0 : total;
  const { error } = await supabase.from("pedidos")
    .update({ forma_pagamento: forma, valor_pago: novoPago })
    .eq("id", pedido.id);
  if (error) {
    return `Não consegui atualizar o pagamento da #${pedido.numero}: ${error.message}`;
  }
  if (forma !== "fiado" && total - pagoAntes > 0) {
    await supabase.from("pagamentos").insert({
      pedido_id: pedido.id,
      cliente_id: pedido.cliente_id ?? null,
      valor: total - pagoAntes,
      forma,
      tipo: "recebimento",
    });
  }
  return forma === "fiado"
    ? `✅ Encomenda #${pedido.numero} da ${cli.nome}: pagamento atualizado pra pendente, total ${brl(total)}.`
    : `✅ Encomenda #${pedido.numero} da ${cli.nome}: pagamento atualizado pra ${forma}, ${brl(total)} pago. Falta R$ 0,00.`;
}


// "manda foto do pedido da Pamonharia pra ela de hoje" (dono, 2026-12-12
// 16:21 — antes nao entendia). Manda a imagem do pedido confirmado com
// legenda completa (numero, itens, total, pago/falta) pra lanchonete e
// confirma pro dono. Pedido de hoje; se nao houver hoje, o mais recente.
async function enviarFotoPedidoDono(t: string): Promise<string | null> {
  if (!supabase) return null;
  if (!/(manda|envia|manda foto|envia foto)/.test(t) || !/foto|imagem/.test(t)) {
    return null;
  }
  const cliKey = Object.keys(LANCHONETES).find((k) => t.includes(k));
  if (!cliKey) return null;
  const cli = LANCHONETES[cliKey];
  const deslocado = new Date(Date.now() - 4 * 60 * 60 * 1000);
  const inicioDia = new Date(Date.UTC(
    deslocado.getUTCFullYear(), deslocado.getUTCMonth(), deslocado.getUTCDate(), 4, 0, 0,
  )).toISOString();
  let { data: pedido } = await supabase
    .from("pedidos")
    .select("id, numero, total, valor_pago, forma_pagamento, status, created_at")
    .eq("tipo", "encomenda")
    .eq("telefone", cli.telefone)
    .neq("status", "cancelado")
    .gte("created_at", inicioDia)
    .order("numero", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!pedido) {
    const r = await supabase
      .from("pedidos")
      .select("id, numero, total, valor_pago, forma_pagamento, status, created_at")
      .eq("tipo", "encomenda")
      .eq("telefone", cli.telefone)
      .neq("status", "cancelado")
      .order("numero", { ascending: false })
      .limit(1)
      .maybeSingle();
    pedido = r.data;
  }
  if (!pedido) return `Não achei encomenda da ${cli.nome} no painel pra mandar a foto.`;
  const { data: itens } = await supabase
    .from("pedido_itens")
    .select("nome, quantidade, subtotal")
    .eq("pedido_id", pedido.id);
  const linhas = (itens ?? [])
    .filter((i: any) => !/componente/i.test(i.nome))
    .map((i: any) => `${i.quantidade}x ${i.nome} — ${brl(Number(i.subtotal))}`);
  const falta = Math.max(0, Number(pedido.total) - Number(pedido.valor_pago ?? 0));
  const legenda = [
    `Encomenda #${pedido.numero} — ${cli.nome}`,
    ...linhas,
    `Total: ${brl(Number(pedido.total))}`,
    falta > 0.01 ? `Pendente: ${brl(falta)}` : "Pago ✅",
  ].join("\n");
  await graphPost({
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: cli.telefone,
    type: "image",
    image: {
      link: "https://delicia-coxis-loja.pages.dev/figurinha-pedido-confirmado.jpg",
      caption: legenda,
    },
  });
  return `✅ Foto da encomenda #${pedido.numero} enviada pra ${cli.nome}: total ${brl(Number(pedido.total))}${falta > 0.01 ? `, pendente ${brl(falta)}` : ", pago"}.`;
}

// Comandos naturais do dono (2026-12-14, prints dele):
// "Coxi's avisa Fatinha que pedido dela esta fritando" e
// "Coxi's coloca taxa de 7R$ nesse pedido da Pamonharia" — os dois
// caiam em "Nao entendi o comando". "Nesse pedido" = encomenda mais
// recente daquela lanchonete (na hora era a #406, recem-registrada).
function clienteLanchonete(t: string) {
  const cliKey = Object.keys(LANCHONETES).find((k) => t.includes(k));
  return cliKey ? LANCHONETES[cliKey] : null;
}

async function pedidoEncomendaDono(
  cli: { nome: string; telefone: string } | null,
  numero: number | null,
) {
  if (!supabase || (!cli && !numero)) return null;
  let consulta = supabase
    .from("pedidos")
    .select(
      "id, numero, total, subtotal, taxa_entrega, valor_pago, forma_pagamento, status, modalidade, cliente_nome, telefone",
    )
    .eq("tipo", "encomenda")
    .neq("status", "cancelado");
  if (numero) consulta = consulta.eq("numero", numero);
  if (cli) consulta = consulta.eq("telefone", cli.telefone);
  const { data } = await consulta
    .order("numero", { ascending: false })
    .limit(1)
    .maybeSingle();
  return data ?? null;
}

function numeroPedidoNoComando(t: string): number | null {
  const m = t.match(/(?:pedido|encomenda)\s*#?\s*(\d{3,})|#\s*(\d{3,})/);
  return m ? Number(m[1] ?? m[2]) : null;
}

// Pedido pra comando de taxa: pelo numero acha QUALQUER pedido do
// painel (delivery ou encomenda — #408 e delivery e o comando so
// procurava encomenda, respondendo "nao achei"); lanchonete citada
// continua na encomenda mais recente dela; cliente delivery citado
// pelo nome ("taxa de 2 no pedido da Maria") acha o pedido mais
// recente dela pelo nome.
async function pedidoTaxaDono(
  cli: { nome: string; telefone: string } | null,
  numero: number | null,
  t: string,
) {
  if (!supabase) return null;
  const colunas =
    "id, numero, tipo, total, subtotal, taxa_entrega, valor_pago, forma_pagamento, status, modalidade, cliente_nome, telefone";
  if (numero) {
    const { data } = await supabase
      .from("pedidos")
      .select(colunas)
      .eq("numero", numero)
      .neq("status", "cancelado")
      .maybeSingle();
    return data ?? null;
  }
  if (cli) return await pedidoEncomendaDono(cli, null);
  const m = t.match(
    /pedido\s+(?:da|do|de)\s+([a-z][a-z ]{1,40}?)(?:\s+taxa|\s*$)/,
  );
  const nomeBusca = (m?.[1] ?? "").trim();
  if (nomeBusca.length < 3) return null;
  const { data } = await supabase
    .from("pedidos")
    .select(colunas)
    .ilike("cliente_nome", `%${nomeBusca}%`)
    .neq("status", "cancelado")
    .order("numero", { ascending: false })
    .limit(1)
    .maybeSingle();
  return data ?? null;
}

// "avisa a Fatinha que o pedido dela esta fritando" (tambem pronto,
// saiu pra entrega, entregue, confirmado): manda mensagem curta pra
// lanchonete, atualiza o status no painel sem regredir, e confirma
// pro dono. Sem a palavra "pendente" na mensagem ao cliente.
async function avisarStatusDono(t: string): Promise<string | null> {
  if (!supabase) return null;
  if (/foto|imagem/.test(t)) return null; // foto e do enviarFotoPedidoDono
  if (!/(avisa|avisar|manda|mandar|diz|fala|informa|notifica)/.test(t)) {
    return null;
  }
  const alvo = /saiu|a caminho|foi pra entrega|foi para entrega/.test(t)
    ? { status: "saiu_entrega", texto: "saiu para entrega", rank: 4 }
    : /entregue|entregou/.test(t)
    ? { status: "entregue", texto: "foi entregue", rank: 5 }
    : /pronto|pronta/.test(t)
    ? { status: "pronto", texto: "está pronto", rank: 3 }
    : /fritando|fritar|preparando|producao|separando|montando/.test(t)
    ? {
      status: "producao",
      texto: /frit/.test(t) ? "está fritando" : "está sendo preparado",
      rank: 2,
    }
    : /confirmado|confirmada|aceito/.test(t)
    ? { status: "confirmado", texto: "foi confirmado", rank: 1 }
    : null;
  if (!alvo) return null;
  const cli = clienteLanchonete(t);
  const numero = numeroPedidoNoComando(t);
  if (!cli && !numero) return null;
  const pedido = await pedidoEncomendaDono(cli, numero);
  const nome = cli?.nome ?? pedido?.cliente_nome ?? "cliente";
  const telefone = cli?.telefone ?? pedido?.telefone ?? "";
  if (!telefone) return null;
  const rankAtual: Record<string, number> = {
    aguardando: 0,
    confirmado: 1,
    producao: 2,
    pronto: 3,
    saiu_entrega: 4,
    entregue: 5,
  };
  if (
    pedido && alvo.rank > (rankAtual[String(pedido.status)] ?? 0)
  ) {
    await supabase.from("pedidos")
      .update({ status: alvo.status })
      .eq("id", pedido.id);
  }
  const saudacao = saudacaoPorHorario(lojaNow().minutos);
  const mensagem = pedido
    ? `${saudacao} Seu pedido #${pedido.numero} ${alvo.texto}!`
    : `${saudacao} Seu pedido ${alvo.texto}!`;
  try {
    await sendWhatsAppText(telefone, mensagem);
  } catch (err) {
    console.error("Aviso de status pra lanchonete falhou:", err);
    return `Não consegui avisar a ${nome} agora. Tenta de novo em instantes.`;
  }
  await supabase.from("whatsapp_eventos").insert({
    message_id: `aviso-dono-${telefone}-${Date.now()}`,
    telefone,
    tipo_mensagem: "sistema",
    texto: mensagem,
    erro: "aviso_status_dono",
    payload: { pedido: pedido?.numero ?? null, status: alvo.status },
  }).then(() => {}, () => {});
  return pedido
    ? `✅ Avisei a ${nome}: pedido #${pedido.numero} ${alvo.texto}.`
    : `✅ Avisei a ${nome}: pedido ${alvo.texto}.`;
}

// "coloca taxa de 7R$ nesse pedido da Pamonharia" (tambem "taxa de
// entrega de R$ 7,00 no pedido #406", "adiciona 7 de taxa", "tira a
// taxa"): grava taxa_entrega e total = subtotal + taxa no banco,
// na encomenda mais recente da lanchonete ou no numero citado.
async function aplicarTaxaDono(t: string): Promise<string | null> {
  if (!supabase) return null;
  if (!/taxa/.test(t)) return null;
  if (
    !/(coloca|colocar|poe|por|adiciona|adicionar|inclui|incluir|atualiza|atualizar|muda|mudar|altera|alterar|tira|tirar|remove|remover|taxa de)/.test(t)
  ) {
    return null;
  }
  const cli = clienteLanchonete(t);
  const numero = numeroPedidoNoComando(t);
  if (!cli && !numero && !/pedido\s+(da|do|de)\s+[a-z]/.test(t)) return null;
  let taxa: number | null = null;
  if (/(tira|tirar|remove|remover|sem)\s+(a\s+)?taxa/.test(t)) {
    taxa = 0;
  } else {
    const m = t.match(
      /taxa(?:\s+de\s+entrega)?\s*(?:de\s*)?(?:r\$\s*)?(\d+(?:[.,]\d{1,2})?)/,
    ) ?? t.match(/(\d+(?:[.,]\d{1,2})?)\s*(?:r\$|reais)?\s*(?:de\s+)?taxa/);
    if (m) taxa = Number(m[1].replace(",", "."));
    if (taxa === null) {
      const extenso: Record<string, number> = {
        um: 1, dois: 2, tres: 3, quatro: 4, cinco: 5,
        seis: 6, sete: 7, oito: 8, nove: 9, dez: 10,
      };
      const palavra = Object.keys(extenso).find((p) =>
        new RegExp(`taxa[^.]*\\b${p}\\b|\\b${p}\\b[^.]*taxa`).test(t)
      );
      if (palavra) taxa = extenso[palavra];
    }
  }
  if (taxa === null || !Number.isFinite(taxa) || taxa < 0) {
    return "Me diz o valor da taxa assim: \"coloca taxa de 7 no pedido da Pamonharia\".";
  }
  if (taxa > 100) {
    return `Taxa de ${brl(taxa)} parece alta demais, não coloquei. Confere o valor e manda de novo.`;
  }
  const pedido = await pedidoTaxaDono(cli, numero, t);
  if (!pedido) {
    return numero
      ? `Não achei o pedido #${numero} no painel pra colocar a taxa.`
      : cli
      ? `Não achei encomenda da ${cli.nome} no painel pra colocar a taxa.`
      : "Não achei esse pedido no painel pra colocar a taxa. Manda o número assim: \"coloca taxa de 2 no pedido #408\".";
  }
  const nome = cli?.nome ?? pedido.cliente_nome ?? "cliente";
  const taxaAntes = Number(pedido.taxa_entrega ?? 0);
  const subtotal = Number(pedido.subtotal ?? 0) > 0
    ? Number(pedido.subtotal)
    : Number(pedido.total) - taxaAntes;
  const novoTotal = Math.round((subtotal + taxa) * 100) / 100;
  const { data: atualizado, error } = await supabase
    .from("pedidos")
    .update({
      taxa_entrega: taxa,
      total: novoTotal,
      modalidade: taxa > 0 ? "delivery" : pedido.modalidade,
    })
    .eq("id", pedido.id)
    .select("numero, subtotal, taxa_entrega, total, valor_pago")
    .single();
  if (error || !atualizado) {
    return `Não consegui colocar a taxa no pedido #${pedido.numero}: ${error?.message ?? "erro no banco"}.`;
  }
  const falta = Math.max(
    0,
    Number(atualizado.total) - Number(atualizado.valor_pago ?? 0),
  );
  if (Math.abs(taxaAntes - taxa) < 0.005) {
    return `✅ O pedido #${atualizado.numero} da ${nome} já estava com taxa de ${brl(taxa)}: total ${brl(Number(atualizado.total))}. Nada mudou.`;
  }
  return taxa > 0
    ? `✅ Taxa de ${brl(taxa)} colocada no pedido #${atualizado.numero} da ${nome}: salgados ${brl(subtotal)} + taxa ${brl(taxa)} = total ${brl(Number(atualizado.total))}. Falta ${brl(falta)}.`
    : `✅ Taxa tirada do pedido #${atualizado.numero} da ${nome}: total ${brl(Number(atualizado.total))}. Falta ${brl(falta)}.`;
}

// Executa um comando do dono (mesma logica pro numero pessoal e pro
// echo do aplicativo). Retorna a resposta e o marcador pro log, ou
// null se o texto nao for comando conhecido.
async function executarComandoDono(
  text: string,
  jaTraduziu = false,
): Promise<{ resposta: string; erro: string } | null> {
  const cmdIa = comandoIa(text);
  if (cmdIa) {
    await supabase!.from("configuracoes")
      .update({ ia_ativa: cmdIa === "ligar" })
      .eq("id", 1);
    return {
      resposta: cmdIa === "ligar"
        ? "🤖 IA ligada! Voltei a atender os clientes no WhatsApp. Pra pausar, manda: desliga a ia"
        : "⏸️ IA pausada! Não respondo mais os clientes — você assume o atendimento. Seus comandos continuam funcionando. Pra voltar, manda: liga a ia",
      erro: "comando_dono",
    };
  }
  const cmd = comandoDono(text);
  if (cmd) {
    if (cmd === "fechar") {
      await supabase!.from("configuracoes")
        .update({ loja_aberta: false, loja_abertura_manual: false })
        .eq("id", 1);
    } else {
      await supabase!.from("configuracoes")
        .update({ loja_aberta: true, loja_abertura_manual: true })
        .eq("id", 1);
    }
    return {
      resposta: cmd === "fechar"
        ? "🔒 Fechado! Hoje a loja não abre. Vou avisar os clientes que esta fechado. Amanhã volta ao horário normal sozinha. Pra reabrir hoje, manda: vamos abrir"
        : "🔓 Aberto! Loja funcionando agora. Vou atender os clientes normalmente. Pra fechar, manda: hoje não vamos abrir",
      erro: cmd === "fechar" ? "dono_fechou" : "dono_abriu",
    };
  }
  const t = text.toLowerCase().normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "").trim();
  // Atendimento humano: dono devolve a conversa pra IA voltar a atender.
  const devolve = t.match(
    /(?:devolve|devolver|volta a ia|ia volta).*?(\d{10,13})/,
  );
  if (devolve) {
    const fone = devolve[1].startsWith("55") ? devolve[1] : `55${devolve[1]}`;
    await supabase!.from("whatsapp_eventos").insert({
      message_id: `ia-devolvida-${fone}-${Date.now()}`,
      telefone: fone,
      tipo_mensagem: "sistema",
      texto: "Dono devolveu a conversa pra IA",
      erro: "ia_devolvida",
      payload: { intencao: "humano", canal: "delivery" },
    });
    return {
      resposta:
        `🤖 Conversa do ${fone} devolvida pra IA. Volto a atender esse cliente normalmente.`,
      erro: "comando_dono",
    };
  }
  const prod = t.match(
    /(?:produzi|fiz|producao de?)\s+(\d+)\s+(coxinha|risole|enroladinho|apolo|carne)/,
  );
  const perda = t.match(
    /(?:perdi|estragou|perda de?)\s+(\d+)\s+(coxinha|risole|enroladinho|apolo|carne)/,
  );
  let resposta = "";
  if (prod) {
    resposta = await ajustarEstoqueDono(prod[2], Number(prod[1]), t);
  } else if (perda) {
    resposta = await ajustarEstoqueDono(perda[2], -Number(perda[1]), t);
  } else if (/^estoque/.test(t)) {
    resposta = await estoqueTexto();
  } else if (/fechamento|caixa de hoje|quanto vendeu/.test(t)) {
    resposta = await fechamentoHoje();
  } else if (/pendente|devendo|quem deve/.test(t) &&
    !/pagamento|atualiza|monta|pedido d/.test(t)) {
    resposta = await pendentesTexto();
  } else if (/pedidos de hoje|encomendas de hoje|o que entrou hoje/.test(t)) {
    resposta = await pedidosHojeTexto();
  } else if (/resumo do dia|resumo de hoje|painel/.test(t)) {
    resposta = await resumoDiaTexto();
  } else if (/relatorio.*(semana|semanal)|vendas da semana/.test(t)) {
    resposta = await relatorioTexto(7, "últimos 7 dias");
  } else if (/relatorio.*(mes|mensal)|vendas do mes/.test(t)) {
    resposta = await relatorioTexto(30, "últimos 30 dias");
  } else if (/ingrediente/.test(t)) {
    const { data: ings } = await supabase.from("ingredientes_estoque")
      .select("*").order("nome");
    resposta = ings?.length
      ? "🥘 Estoque de ingredientes:\n" + ings.map((i: any) =>
        `• ${i.nome}: ${i.quantidade} ${i.unidade}${Number(i.quantidade) <= Number(i.minimo) ? " ⚠ acabando" : ""}`
      ).join("\n")
      : "Nenhum ingrediente cadastrado ainda. Cadastra em Ajustes → Estoque de Ingredientes no aplicativo.";
  } else if (/custo.*(produz|coxinha|risole|enroladinho|apolo|carne|salgado)|quanto custa produzir|ficha tecnica|margem/.test(t)) {
    resposta = await custoProducaoTexto(t);
  } else if (/previsao|quanto vou vender|producao sugerida|quanto produzir/.test(t)) {
    resposta = await previsaoTexto();
  } else if (/^(gastei|despesa|comprei|paguei)\s/.test(t)) {
    resposta = await registrarDespesa(t) ??
      "Me diz assim: \"gastei 50 de óleo\" ou \"comprei 200 de frango\".";
  } else if (/lucro|quanto gastei|despesas do mes|financeiro/.test(t)) {
    resposta = await lucroTexto();
  } else if (/faturamento|limite.*mei|teto.*mei|quanto faturei/.test(t)) {
    resposta = await faturamentoTexto();
  } else if (/^(pedido|encomenda)\s*#?\s*(\d+)$/.test(t)) {
    resposta = await pedidoNumeroTexto(Number(t.match(/(\d+)$/)![1]));
  } else {
    // Ordem: foto -> avisar status -> taxa -> encomenda nova ->
    // pagamento. "avisa que esta fritando" e "coloca taxa nesse
    // pedido" nao podem virar encomenda nova nem atualizacao.
    resposta = await enviarFotoPedidoDono(t) ??
      await avisarStatusDono(t) ??
      await aplicarTaxaDono(t) ??
      await registrarEncomendaDono(t) ??
      await atualizarPagamentoDono(t) ?? "";
  }
  if (resposta) return { resposta, erro: "comando_dono" };
  // Cerebro: linguagem livre -> IA traduz -> codigo executa validado.
  if (!jaTraduziu) {
    const canonico = await traduzirComandoDono(text);
    if (canonico) return await executarComandoDono(canonico, true);
  }
  return null;
}

// Echo do aplicativo so vira comando se comecar com "Robozinho",
// "Coxi's"/"Coxis"/"Coxi" ou "Delicia"/"Delicia Coxi's" (nome que o
// dono usa pra chamar a IA; print dele 2026-12-12 14:29 nao executou
// porque so "Robozinho" era aceito).
// Devolve o texto do comando sem o prefixo, ou null pra ignorar.
// "Coxi's"/"Delicia" so valem como comando em "Mensagens para mim"
// (aceitarNomeIA): numa conversa com cliente, comecar com o nome da
// loja e conversa normal dele e nao pode virar comando nem tirar o
// silencio de "dono assumiu". "Robozinho" vale como antes.
function comandoDoEcho(text: string, aceitarNomeIA = true): string | null {
  const limpo = String(text ?? "").trim();
  const normalizado = limpo.toLowerCase().normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[’‘`]/g, "'");
  const prefixo = normalizado.match(
    /^(robozinho|coxi'?s|coxi|delicia(\s+coxi'?s)?)\b/,
  );
  if (!prefixo) return null;
  if (prefixo[1] !== "robozinho" && !aceitarNomeIA) return null;
  const resto = limpo
    .replace(
      /^\s*(robozinho|coxi['’‘`]?s|coxi|del[íi]cia(\s+coxi['’‘`]?s)?)\b[\s:,-]*/i,
      "",
    )
    .trim();
  return resto || null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  // Verificacao inicial do webhook feita pelo painel Meta.
  if (req.method === "GET") {
    const url = new URL(req.url);
    const mode = url.searchParams.get("hub.mode");
    const token = url.searchParams.get("hub.verify_token");
    const challenge = url.searchParams.get("hub.challenge");
    if (
      mode === "subscribe" && token && VERIFY_TOKEN &&
      token === VERIFY_TOKEN && challenge
    ) {
      return new Response(challenge, {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      });
    }
    return new Response("Verificação inválida", { status: 403 });
  }

  if (req.method !== "POST") return json({ error: "Método não permitido" }, 405);
  if (!supabase) return json({ error: "Supabase secrets não configurados" }, 500);

  const rawBody = await req.text();
  const signatureOk = await validMetaSignature(
    rawBody,
    req.headers.get("x-hub-signature-256"),
  );
  if (!signatureOk) return json({ error: "Assinatura Meta inválida" }, 401);

  let payload: any;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return json({ error: "JSON inválido" }, 400);
  }

  const messages: any[] = [];
  const echoes: any[] = [];
  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field === "smb_message_echoes") {
        for (const echo of change.value?.message_echoes ?? []) {
          echoes.push({ echo, metadata: change.value?.metadata ?? {} });
        }
        continue;
      }
      // So o campo messages vira atendimento; history, state_sync e
      // outros campos de coexistencia sao ignorados em silencio.
      if (change.field && change.field !== "messages") continue;
      for (const message of change.value?.messages ?? []) {
        messages.push({ message, contacts: change.value?.contacts ?? [] });
      }
    }
  }

  // Comando do dono pelo proprio numero da loja: o que ele envia pelo
  // aplicativo WhatsApp Business volta aqui como echo. So age com os
  // prefixos de comando (Robozinho/Coxi's/Delicia); o resto e conversa
  // normal e nao e registrado como comando.
  for (const item of echoes) {
    const e = item.echo;
    const echoId = String(e.id ?? "");
    const de = String(e.from ?? "").replace(/\D/g, "");
    const textoEcho = e.type === "text" ? String(e.text?.body ?? "") : "";
    const paraEcho = String(e.to ?? "").replace(/\D/g, "");
    // "Mensagens para mim" (destino = proprio numero da loja ou o
    // pessoal dele): ai "Coxi's"/"Delicia" tambem e comando. Numa
    // conversa com cliente, so "Robozinho" comanda.
    const paraSiMesmo = !paraEcho || paraEcho === OWNER_NUMBER ||
      paraEcho.endsWith(STORE_NUMBER.slice(-8));
    const comando = textoEcho
      ? comandoDoEcho(textoEcho, paraSiMesmo)
      : null;
    if (!echoId) continue;
    // Remetente tem que ser o numero da loja (com ou sem o 9).
    if (!de.endsWith(STORE_NUMBER.slice(-8))) continue;
    const pnid = String(item.metadata?.phone_number_id ?? "");
    if (pnid && WA_PHONE_NUMBER_ID && pnid !== WA_PHONE_NUMBER_ID) continue;
    // Comando velho (sync/retry antigo) nao executa.
    const tsEcho = Number(e.timestamp ?? 0);
    if (tsEcho && Date.now() / 1000 - tsEcho > 60 * 60) continue;
    if (!comando) {
      // Dono respondendo manualmente um cliente: a IA fica em silencio
      // naquela conversa por 2 horas pra nao atrapalhar (regra dele).
      const para = String(e.to ?? "").replace(/\D/g, "");
      if (para && para !== OWNER_NUMBER &&
        !para.endsWith(STORE_NUMBER.slice(-8))) {
        await supabase.from("whatsapp_eventos").insert({
          message_id: echoId,
          telefone: para,
          tipo_mensagem: "smb_echo",
          texto: null,
          payload: { field: "smb_message_echoes" },
          erro: "dono_assumiu",
        });
      }
      continue;
    }

    const { error: echoInsertError } = await supabase.from("whatsapp_eventos")
      .insert({
        message_id: echoId,
        telefone: OWNER_NUMBER,
        tipo_mensagem: "smb_echo",
        texto: textoEcho,
        payload: { echo: e, field: "smb_message_echoes" },
      });
    if (echoInsertError?.code === "23505") continue; // dedupe
    if (echoInsertError) {
      console.error("Falha ao registrar echo:", echoInsertError.message);
      continue;
    }
    try {
      const resultado = await executarComandoDono(comando);
      const resposta = resultado?.resposta ??
        "🤖 Nao entendi o comando. Exemplos: \"Coxi's estoque\", \"Coxi's monta pedido da padaria, 20 coxinha, pagamento pendente\", \"Coxi's avisa Fatinha que o pedido esta fritando\", \"Coxi's coloca taxa de 7 nesse pedido da Pamonharia\", \"Robozinho fechamento\".";
      // Confirmacao sempre em texto, so pro pessoal do dono.
      await sendWhatsAppText(OWNER_NUMBER, resposta);
      await supabase.from("whatsapp_eventos")
        .update({
          processado_em: new Date().toISOString(),
          erro: resultado?.erro ?? "comando_dono",
          payload: { echo: e, field: "smb_message_echoes", reply: resposta },
        })
        .eq("message_id", echoId);
    } catch (err) {
      console.error("Comando via echo falhou:", err);
      await supabase.from("whatsapp_eventos")
        .update({ erro: "skip:echo_falhou" })
        .eq("message_id", echoId);
      await alertOwner(
        "⚠️ Robozinho: nao consegui executar seu comando pelo numero da loja. Manda de novo do seu pessoal pra loja, por favor.",
      );
    }
  }

  for (const item of messages) {
    const m = item.message;
    const phone = String(m.from ?? "").replace(/\D/g, "");
    const messageId = String(m.id ?? "");
    const type = String(m.type ?? "unknown");
    const buttonReply = type === "interactive"
      ? m.interactive?.button_reply
      : null;
    const nomeCliente = String(item.contacts?.[0]?.profile?.name ?? "").trim();
    const primeiroNome = nomeCliente.split(/\s+/)[0] ?? "";
    let text = type === "text"
      ? String(m.text?.body ?? "")
      : buttonReply
      ? String(buttonReply.title ?? "")
      : "";
    if (type === "audio") text = "[áudio do cliente]";
    if (type === "image") {
      text = m.image?.caption ? `[foto] ${m.image.caption}` : "[foto do cliente]";
    }
    if (type === "location") {
      text =
        `[localização] ${m.location?.latitude},${m.location?.longitude} ${m.location?.address ?? ""}`
          .trim();
    }
    if (type === "order") {
      text = "[pedido do catálogo do WhatsApp]" +
        (m.order?.text ? ` ${String(m.order.text).slice(0, 200)}` : "");
      question = text;
    }
    const mediaId = type === "audio"
      ? String(m.audio?.id ?? "")
      : type === "image"
      ? String(m.image?.id ?? "")
      : "";
    // Toque em botao de sugestao vira a pergunta correspondente.
    let question = buttonReply
      ? (BUTTON_QUESTIONS[String(buttonReply.id ?? "")] ?? text)
      : text;
    if (type === "audio") {
      question =
        "O cliente mandou este audio no WhatsApp da loja. Entenda o que ele disse e responda como atendente, seguindo todas as regras. Se o audio nao tiver a ver com a loja, responda somente [SILENCIO].";
    }
    if (type === "image") {
      question =
        "O cliente mandou esta foto no WhatsApp da loja." +
        (m.image?.caption ? ` Legenda da foto: "${m.image.caption}".` : "") +
        " Se for comprovante de Pix ou pagamento, leia o valor e responda confirmando o RECEBIMENTO do comprovante (sem dizer que o pagamento foi aprovado; quem confirma e o dono) e termine a resposta com [ALERTA_DONO]. Se for outra coisa relacionada a loja, responda ajudando. Se nao tiver a ver com a loja, responda somente [SILENCIO].";
    }
    if (!phone || !messageId) continue;

    const { error: insertError } = await supabase.from("whatsapp_eventos")
      .insert({
        message_id: messageId,
        telefone: phone,
        tipo_mensagem: type,
        texto: text || null,
        payload: { message: m, contacts: item.contacts },
      });

    // Unique message_id evita responder duas vezes quando a Meta reenvia.
    // Registra a duplicada bloqueada (id sintetico) pro painel contar.
    if (insertError?.code === "23505") {
      await supabase.from("whatsapp_eventos").insert({
        message_id: `dup-${messageId}-${Date.now()}`,
        telefone: phone,
        tipo_mensagem: "sistema",
        texto: null,
        payload: { duplicada_de: messageId, intencao: "duplicada", canal: "delivery" },
        erro: "duplicada_bloqueada",
      });
      continue;
    }
    if (insertError) {
      console.error("Falha ao registrar mensagem:", insertError.message);
      continue;
    }

    const skip = async (reason: string) => {
      await supabase.from("whatsapp_eventos")
        .update({ erro: `skip:${reason}` })
        .eq("message_id", messageId);
    };

    try {
      // Texto, botao, audio, foto, localizacao e pedido do catalogo
      // ganham resposta (catalogo passa pelo controle de estoque).
      const tiposOk = type === "text" || buttonReply || type === "audio" ||
        type === "image" || type === "location" || type === "order";
      if (!tiposOk || !text.trim()) {
        await skip("nao_texto");
        continue;
      }
      // Mensagem velha (fora da janela de 24h) nao se responde.
      const ts = Number(m.timestamp ?? 0);
      if (ts && Date.now() / 1000 - ts > 24 * 60 * 60) {
        await skip("mensagem_velha");
        continue;
      }
      // Contato pessoal: nunca responder como loja.
      if (await isIgnoredContact(phone)) {
        await skip("contato_pessoal");
        continue;
      }
      // Dono mandou audio: transcreve pra reconhecer o comando falado.
      let donoVeioAudio = false;
      if (phone === OWNER_NUMBER && type === "audio" && mediaId) {
        const midiaDono = await downloadMedia(mediaId);
        const transcricao = midiaDono ? await transcreverAudio(midiaDono) : "";
        if (transcricao) {
          text = transcricao;
          question = transcricao;
          donoVeioAudio = true;
        }
      }
      // Comando do dono pelo WhatsApp pessoal (mesma logica do echo).
      // Aceita com ou sem o prefixo (Robozinho/Coxi's/Delicia).
      if (phone === OWNER_NUMBER && (type === "text" || donoVeioAudio)) {
        const comandoTexto = comandoDoEcho(text) ?? text;
        const resultado = await executarComandoDono(comandoTexto);
        if (resultado) {
          await markRead(messageId);
          if (donoVeioAudio) await responderDonoAudio(phone, resultado.resposta);
          else await sendWhatsAppText(phone, resultado.resposta);
          await supabase.from("whatsapp_eventos")
            .update({
              processado_em: new Date().toISOString(),
              erro: resultado.erro,
              payload: {
                message: m,
                contacts: item.contacts,
                reply: resultado.resposta,
              },
            })
            .eq("message_id", messageId);
          continue;
        }
      }
      // IA pausada pelo dono: conversa desligada, mas montagem
      // automatica de pedido fechado ligada no horario de pedido.
      // Excecao (2026-12-15/19): sabado/domingo ou dia que o dono
      // fechou, avisa 1x/dia somente o cliente delivery que mandar
      // mensagem, sem religar a atendente IA e sem montar pedido.
      // Lanchonete e contato pessoal seguem sem aviso.
      if (phone !== OWNER_NUMBER && !await iaAtiva()) {
        if (
          !LANCHONETE_NUMEROS.has(phone) &&
          await deveAvisarFechada()
        ) {
          if (await avisouFechadaHoje(phone)) {
            await skip("fechada_ja_avisou");
            continue;
          }
          const contextoFechada = await lojaContexto(phone, primeiroNome);
          const aviso = contextoFechada.estado.aviso;
          await markRead(messageId);
          await enviarAvisoFechada(
            phone,
            aviso,
            contextoFechada.estado.tipo,
          );
          await supabase.from("whatsapp_eventos")
            .update({
              processado_em: new Date().toISOString(),
              erro: null,
              payload: {
                message: m,
                contacts: item.contacts,
                reply: aviso,
                intencao: "loja_fechada_hoje",
                canal: "delivery",
              },
            })
            .eq("message_id", messageId);
          continue;
        }
        let montou=false;
        if (horarioPedidoAuto() && !LANCHONETE_NUMEROS.has(phone)) {
          try {
            if (type === "image" && mediaId) {
              if (await processarComprovantePix(phone, mediaId)) {
                await markRead(messageId);
                await sendWhatsAppText(phone, "Recebi o comprovante, obrigado! Pagamento registrado ✅");
                montou=true;
              }
            } else if (type === "text") {
              let dados=parsePedidoEstruturado(text);
              if (!dados) {
                const { data: recentes } = await supabase.from("whatsapp_eventos")
                  .select("texto,recebido_em").eq("telefone",phone)
                  .eq("tipo_mensagem","text")
                  .gte("recebido_em",new Date(Date.now()-2*3600*1000).toISOString())
                  .order("recebido_em",{ascending:false}).limit(12);
                const textos=(recentes??[]).map((r:any)=>String(r.texto??"")).filter(Boolean).reverse();
                dados=parsePedidoChatFechado(textos,nomeCliente);
              }
              if (dados) montou=await montarAutomatico(phone,dados);
            }
          } catch (e) {
            console.error("Montagem automatica falhou:",e);
            await alertOwner(`⚠️ Delícia Coxi's — pedido fechado de ${nomeCliente || "cliente"} (${phone}) não montou sozinho: ${e instanceof Error ? e.message : String(e)}. Olha a conversa e monta pra ele.`);
            montou=true;
          }
        }
        if (montou) {
          await supabase.from("whatsapp_eventos")
            .update({processado_em:new Date().toISOString(),erro:"montagem_automatica"})
            .eq("message_id",messageId);
        } else {
          await skip("ia_pausada");
        }
        continue;
      }
      // Comprovante Pix (delivery ou lanchonete): baixa automatica.
      if (type === "image" && mediaId && phone !== OWNER_NUMBER) {
        if (await processarComprovantePix(phone, mediaId)) {
          await markRead(messageId);
          await sendWhatsAppText(
            phone,
            "Recebi o comprovante, obrigado! Pagamento registrado ✅",
          );
          await supabase.from("whatsapp_eventos")
            .update({ processado_em: new Date().toISOString(), erro: "pix_baixa_automatica" })
            .eq("message_id", messageId);
          continue;
        }
      }
      // Cliente lanchonete: quem atende e o dono, atendente nao responde.
      if (LANCHONETE_NUMEROS.has(phone)) {
        await skip("cliente_lanchonete_dono");
        continue;
      }
      // Dono assumiu essa conversa manualmente (ultimas 2h): silencio.
      {
        const desde = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
        const { data: assumiu } = await supabase
          .from("whatsapp_eventos")
          .select("erro, recebido_em")
          .eq("telefone", phone)
          .in("erro", ["dono_assumiu", "ia_devolvida"])
          .gte("recebido_em", desde)
          .order("recebido_em", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (assumiu?.erro === "dono_assumiu") {
          await skip("dono_atendendo");
          continue;
        }
      }
      // Teto anti-irritacao / anti-loop.
      if (await repliesLastHour(phone) >= MAX_REPLIES_PER_HOUR) {
        await skip("teto_respostas");
        continue;
      }

      // Agrupar mensagens rapidas + claim idempotente: espera o
      // intervalo e, se chegou mensagem mais nova do mesmo cliente
      // ainda nao processada, esta cede a vez (a mais nova responde
      // uma vez so, com esta no historico). Claim marca 'processando'
      // so se ninguem pegou antes (fila por conversa, sem duplicar).
      if (AGRUPAR_MS > 0 && (type === "text" || type === "audio" || buttonReply)) {
        await new Promise((r) => setTimeout(r, AGRUPAR_MS));
        const { data: minha } = await supabase.from("whatsapp_eventos")
          .select("recebido_em").eq("message_id", messageId).maybeSingle();
        const { data: outras } = await supabase.from("whatsapp_eventos")
          .select("message_id, recebido_em, processado_em, erro")
          .eq("telefone", phone)
          .neq("message_id", messageId)
          .in("tipo_mensagem", ["text", "audio", "interactive"])
          .gte("recebido_em", new Date(Date.now() - 60000).toISOString())
          .order("recebido_em", { ascending: false })
          .limit(10);
        if (minha && deveAgrupar(minha.recebido_em, outras ?? [])) {
          await supabase.from("whatsapp_eventos")
            .update({
              erro: "skip:agrupada",
              payload: { message: m, contacts: item.contacts, agrupada: true, intencao: classificarIntencao(text, type), canal: "delivery" },
            })
            .eq("message_id", messageId);
          continue;
        }
      }
      {
        const { data: claim } = await supabase.from("whatsapp_eventos")
          .update({ erro: "processando" })
          .eq("message_id", messageId)
          .is("processado_em", null)
          .is("erro", null)
          .select("message_id");
        if (!claim?.length) continue; // ja pega/processada: idempotente
      }

      await markRead(messageId);

      // Localizacao do cliente: confirma e manda pro dono com o mapa.
      if (type === "location") {
        const lat = m.location?.latitude;
        const lng = m.location?.longitude;
        const ack = "Recebi sua localização 📍 Obrigado! É só finalizar o pedido pelo link que a gente entrega aí.";
        await sendWhatsAppText(phone, ack);
        await alertOwner(
          `📍 Delícia Coxi's — ${nomeCliente || "cliente"} (${phone}) mandou a localização: https://maps.google.com/?q=${lat},${lng}` +
            (m.location?.address ? `\nEndereço: ${m.location.address}` : ""),
        );
        await supabase.from("whatsapp_eventos")
          .update({
            processado_em: new Date().toISOString(),
            erro: "alerta_dono",
            payload: { message: m, contacts: item.contacts, reply: ack },
          })
          .eq("message_id", messageId);
        continue;
      }

      const [contexto, historico] = await Promise.all([
        lojaContexto(phone, primeiroNome),
        historicoConversa(phone, messageId),
      ]);
      alertaEstoqueBaixo(contexto.aberta).catch(() => {});

      // Loja fechada (regra do dono 2026-12-12): so avisa que esta
      // fechada, uma vez por dia, e nada mais. Excecao: agendamento com
      // horario certo, que a IA anota e avisa o dono.
      const querAgendar = /agend|amanha|para as \d|pras \d/i.test(text) &&
        /\d{1,2}(:\d{2})?\s*(h|horas)?\b/.test(text);
      if (contexto.aberta === false && !querAgendar) {
        if (await avisouFechadaHoje(phone)) {
          await skip("fechada_ja_avisou");
          continue;
        }
        const aviso = contexto.estado.aviso;
        await enviarAvisoFechada(phone, aviso, contexto.estado.tipo);
        await supabase.from("whatsapp_eventos")
          .update({
            processado_em: new Date().toISOString(),
            erro: null,
            payload: {
              message: m,
              contacts: item.contacts,
              reply: aviso,
            },
          })
          .eq("message_id", messageId);
        continue;
      }

      // Atendimento humano pedido pelo cliente (loja aberta): chama o
      // dono, pausa a IA nessa conversa por 2h (dono_assumiu) e registra.
      // Dono devolve com: "devolve conversa <numero>".
      if (type === "text" && pediuHumano(text)) {
        const ack =
          "Claro! Já chamei o dono pra te atender pessoalmente por aqui 👍";
        await sendWhatsAppText(phone, ack);
        if (!await alertedRecently(phone)) {
          await alertOwner(
            `🙋 Delícia Coxi's — ${nomeCliente || "cliente"} (${phone}) pediu atendimento humano. A IA pausou nessa conversa por 2h. Pra devolver pra IA, manda: devolve conversa ${phone}`,
          );
        }
        await supabase.from("whatsapp_eventos").insert({
          message_id: `dono-assumiu-${phone}-${Date.now()}`,
          telefone: phone,
          tipo_mensagem: "sistema",
          texto: "Cliente pediu humano; IA pausada nessa conversa",
          erro: "dono_assumiu",
          payload: { intencao: "humano", canal: "delivery" },
        });
        await supabase.from("whatsapp_eventos")
          .update({
            processado_em: new Date().toISOString(),
            erro: "alerta_dono",
            payload: {
              message: m,
              contacts: item.contacts,
              reply: ack,
              intencao: "humano",
              canal: "delivery",
            },
          })
          .eq("message_id", messageId);
        continue;
      }

      // Primeira saudacao do dia, loja aberta: fluxo do dono em
      // sequencia - saudacao por horario + nome, "Confira nosso
      // cardapio" com precos/link e a pergunta dos salgados/combo.
      // Nao repete no mesmo dia.
      if (!buttonReply && type === "text" && isGreeting(text) &&
        await repliesToday(phone) === 0) {
        if (contexto.aberta === false) {
          // Fechado: so o aviso, sem botoes/cardapio/pergunta.
          if (await avisouFechadaHoje(phone)) {
            await skip("fechada_ja_avisou");
            continue;
          }
          await enviarAvisoFechada(
            phone,
            contexto.estado.aviso,
            contexto.estado.tipo,
          );
          await supabase.from("whatsapp_eventos")
            .update({
              processado_em: new Date().toISOString(),
              erro: null,
              payload: {
                message: m,
                contacts: item.contacts,
                reply: contexto.estado.aviso,
              },
            })
            .eq("message_id", messageId);
          continue;
        }
        const saudacao = saudacaoPorHorario(lojaNow().minutos, primeiroNome);
        await sendWhatsAppText(phone, saudacao);
        await enviarCardapioCompleto(phone, "", true);
        const body = `${saudacao}\n\n${CARDAPIO_FLUXO}\n\n${PERGUNTA_PEDIDO}`;
        await supabase.from("whatsapp_eventos")
          .update({
            processado_em: new Date().toISOString(),
            erro: null,
            payload: {
              message: m,
              contacts: item.contacts,
              reply: body,
            },
          })
          .eq("message_id", messageId);
        continue;
      }

      // Pedido do catalogo: controle deterministico de estoque delivery
      // (sem depender da IA). Loja fechada ja foi tratada acima com o
      // aviso unico; aqui so loja aberta.
      if (type === "order") {
        const catalogo = await responderPedidoCatalogo(m, nomeCliente);
        await sendWhatsAppText(phone, catalogo.resposta);
        if (catalogo.alertaDono && !await alertedRecently(phone)) {
          await alertOwner(catalogo.alertaDono);
        }
        await supabase.from("whatsapp_eventos")
          .update({
            texto: catalogo.historico,
            processado_em: new Date().toISOString(),
            erro: catalogo.alertaDono ? "alerta_dono" : null,
            payload: {
              message: m,
              contacts: item.contacts,
              reply: catalogo.resposta,
              intencao: "pedido",
              canal: "delivery",
            },
          })
          .eq("message_id", messageId);
        continue;
      }

      // Audio/foto: baixa a midia pra IA entender.
      let media: { base64: string; mime: string } | null = null;
      if (mediaId) {
        media = await downloadMedia(mediaId);
        if (!media) {
          await skip("midia_falhou");
          continue;
        }
      }

      const reply = await askGemini(contexto.texto, historico, question, media);

      if (!reply || reply.includes("[SILENCIO]")) {
        await skip("ia_silencio");
        continue;
      }

      // Assunto da loja que ela nao sabe: silencio pro cliente, aviso pro dono.
      if (reply.includes("[CHAMAR_DONO]")) {
        if (!await alertedRecently(phone)) {
          const contextoTxt = historico.slice(-4)
            .map((h) => `${h.role === "model" ? "IA" : "Cliente"}: ${h.text}`)
            .join("\n");
          await alertOwner(
            `🔔 Delícia Coxi's — dúvida aguardando sua orientação.\nCliente: ${nomeCliente || "cliente"} (${phone})\nPergunta: "${text}"${contextoTxt ? `\nContexto:\n${contextoTxt}` : ""}\nA atendente não soube responder e ficou em silêncio. Responde ele no WhatsApp da loja.`,
          );
        }
        await supabase.from("whatsapp_eventos")
          .update({
            processado_em: new Date().toISOString(),
            erro: "alerta_dono",
          })
          .eq("message_id", messageId);
        continue;
      }

      const alerta = reply.includes("[ALERTA_DONO]");
      let cleanReply = reply.replace(/\[ALERTA_DONO\]/g, "").trim();

      // Etapa 3: bloco [PEDIDO] = cliente confirmou; cria no banco.
      let pedidoCriado: { numero: number; total: number } | null = null;
      let pedidoFalhou = "";
      const bloco = cleanReply.match(/\[PEDIDO\]([\s\S]*?)\[\/PEDIDO\]/);
      if (bloco) {
        cleanReply = cleanReply.replace(bloco[0], "").trim();
        try {
          if (contexto.aberta === false) throw new Error("loja fechada agora");
          const dados = JSON.parse(bloco[1]);
          const criado = await criarPedidoChat(phone, dados);
          pedidoCriado = criado;
          cleanReply +=
            `\n\n✅ Pedido #${criado.numero} montado, já vou mandar pra separar 🍗 Total dos itens: ${brl(criado.total)} (taxa de entrega conforme o endereço, o dono confirma).` +
            (String(dados.pagamento).toLowerCase() === "pix"
              ? "\nPix: adevaldomarques90@gmail.com (ADEVALDO MARQUES DA SILVA). Depois de pagar, manda o comprovante aqui pra gente confirmar 📸"
              : "");
          await alertOwner(
            `🛎️ Delícia Coxi's — PEDIDO NOVO pelo WhatsApp #${criado.numero}: ${dados.nome} (${phone}), ${criado.resumo}, total ${brl(criado.total)}, ${dados.pagamento}. Endereço: ${dados.rua}, ${dados.numero ?? ""}, ${dados.bairro}${dados.referencia ? ` (${dados.referencia})` : ""}. Já caiu no painel.`,
          );
        } catch (e) {
          pedidoFalhou = e instanceof Error ? e.message : String(e);
          cleanReply +=
            "\n\nNão consegui registrar o pedido agora 😕 Já avisei o dono, ele confirma com você por aqui.";
          await alertOwner(
            `⚠️ Delícia Coxi's — ${nomeCliente || "cliente"} (${phone}) confirmou um pedido pelo chat, mas não registrou: ${pedidoFalhou}. Olha a conversa no WhatsApp da loja e monta pra ele.`,
          );
        }
      }
      if (!cleanReply) cleanReply = "Pedido recebido! 🍗";
      const respostaEmAudio = await responderCliente(
        phone,
        cleanReply,
        type === "audio",
      );

      // Sem spam (regra do dono): nao pede localizacao automaticamente
      // em mensagem extra; endereco ela coleta na conversa, se precisar.
      const pediuLocalizacao = false;

      if (alerta && !pedidoCriado && !pedidoFalhou &&
        !await alertedRecently(phone)) {
        await alertOwner(
          `🔔 Delícia Coxi's — ${nomeCliente || "cliente"} (${phone}) escreveu: "${text}". A atendente respondeu, mas precisa de você. Olha a conversa no WhatsApp da loja.`,
        );
      }

      await supabase.from("whatsapp_eventos")
        .update({
          processado_em: new Date().toISOString(),
          erro: (alerta || pedidoCriado || pedidoFalhou)
            ? "alerta_dono"
            : null,
          payload: {
            message: m,
            contacts: item.contacts,
            reply: cleanReply +
              (respostaEmAudio ? " [resposta em áudio]" : "") +
              (pediuLocalizacao ? " [pediu localização]" : "") +
              (pedidoCriado ? ` [pedido #${pedidoCriado.numero} criado]` : "") +
              (pedidoFalhou ? ` [pedido falhou: ${pedidoFalhou}]` : ""),
            intencao: classificarIntencao(text, type),
            canal: "delivery",
          },
        })
        .eq("message_id", messageId);
    } catch (error) {
      // IA ou envio falhou: silencio. O dono ve a mensagem no aplicativo
      // e responde ele mesmo. Nada de texto fixo de reserva.
      const message = error instanceof Error ? error.message : String(error);
      console.error("Falha na Fase 2B:", message);
      await supabase.from("whatsapp_eventos")
        .update({ erro: message })
        .eq("message_id", messageId);
    }
  }

  return json({ received: true, messages: messages.length });
});
