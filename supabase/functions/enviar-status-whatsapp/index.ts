import { createClient } from "jsr:@supabase/supabase-js@2";
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const FIGURINHAS: Record<string, string> = { aguardando: "https://delicia-coxis-loja.pages.dev/figurinha-pedido-confirmado.webp", confirmado: "https://delicia-coxis-loja.pages.dev/figurinha-pedido-confirmado.webp", producao: "https://delicia-coxis-loja.pages.dev/figurinha-em-producao.webp", pronto: "https://delicia-coxis-loja.pages.dev/figurinha-pronto-entrega.webp", saiu_entrega: "https://delicia-coxis-loja.pages.dev/figurinha-saiu-entrega.webp", entregue: "https://delicia-coxis-loja.pages.dev/figurinha-obrigado.webp", cancelado: "https://delicia-coxis-loja.pages.dev/figurinha-pedido-cancelado.webp" };
function json(body: unknown, status = 200) { return new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } }); }
function normalizar(v: unknown) { const d = String(v ?? "").replace(/\D/g, ""); return d.length === 10 || d.length === 11 ? `55${d}` : d; }
async function enviar(telefone: string, mensagem: string, status: string) {
  const token = Deno.env.get("WHATSAPP_ACCESS_TOKEN");
  const phoneId = Deno.env.get("WHATSAPP_PHONE_NUMBER_ID");
  if (!token || !phoneId) return { ok: false, etapa: "mensagem", erro: "WhatsApp da loja não configurado no servidor." };
  const url = `https://graph.facebook.com/v21.0/${phoneId}/messages`;
  const post = async (body: unknown) => { const r = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) }); const j = await r.json().catch(() => ({})); return { ok: r.ok, j }; };
  const erro = (j: any) => `${j?.error?.code ?? ""} ${j?.error?.message ?? "A API do WhatsApp recusou o envio."}`.trim();
  const texto = await post({ messaging_product: "whatsapp", to: telefone, type: "text", text: { body: mensagem.slice(0, 4096) } });
  if (!texto.ok) return { ok: false, etapa: "mensagem", erro: erro(texto.j) };
  const mensagemId = texto.j?.messages?.[0]?.id;
  const fig = await post({ messaging_product: "whatsapp", to: telefone, type: "sticker", sticker: { link: FIGURINHAS[status] } });
  if (!fig.ok) return { ok: false, etapa: "figurinha", erro: erro(fig.j), mensagemId };
  return { ok: true, mensagemId, figurinhaId: fig.j?.messages?.[0]?.id };
}
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (!token) return json({ ok: false, etapa: "mensagem", erro: "Faça login como administrador." }, 401);
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: userData, error: userError } = await admin.auth.getUser(token);
    if (userError || !userData.user) return json({ ok: false, etapa: "mensagem", erro: "Sessão inválida. Faça login de novo." }, 401);
    const { data: papel } = await admin.from("user_roles").select("role").eq("user_id", userData.user.id).eq("role", "admin").maybeSingle();
    if (!papel) return json({ ok: false, etapa: "mensagem", erro: "Somente o administrador logado pode enviar pelo número da loja." });
    const body = await req.json().catch(() => ({}));
    const status = String(body.status ?? "");
    const mensagem = String(body.mensagem ?? "").trim();
    if (!FIGURINHAS[status]) return json({ ok: false, etapa: "mensagem", erro: "Status inválido." });
    if (!mensagem || mensagem.length > 2000) return json({ ok: false, etapa: "mensagem", erro: "Mensagem inválida." });
    let telefone = "";
    let numero: unknown = null;
    if (body.teste) {
      telefone = normalizar(body.telefone);
      const fim = telefone.slice(-11);
      const { data: cfg } = await admin.from("whatsapp_config").select("dono_telefone").limit(1).maybeSingle();
      if (!normalizar(cfg?.dono_telefone).endsWith(fim)) {
        const { data: cli } = await admin.from("clientes").select("id").ilike("telefone", `%${fim}`).limit(1).maybeSingle();
        const { data: ped } = cli ? { data: null } : await admin.from("pedidos").select("id").ilike("telefone", `%${fim}`).limit(1).maybeSingle();
        if (!cli && !ped) return json({ ok: false, etapa: "mensagem", erro: "Número de teste não autorizado: use o WhatsApp do dono ou de um cliente conhecido." });
      }
    } else {
      const pedidoId = String(body.pedidoId ?? "");
      if (!/^[0-9a-f-]{36}$/i.test(pedidoId)) return json({ ok: false, etapa: "mensagem", erro: "Pedido inválido." });
      const { data: pedido, error } = await admin.from("pedidos").select("id, numero, status, telefone").eq("id", pedidoId).maybeSingle();
      if (error) return json({ ok: false, etapa: "mensagem", erro: error.message });
      if (!pedido) return json({ ok: false, etapa: "mensagem", erro: "Pedido não encontrado." });
      if (pedido.status !== status) return json({ ok: false, etapa: "mensagem", erro: "O status do pedido mudou. Atualize a tela e tente de novo." });
      telefone = normalizar(pedido.telefone);
      numero = pedido.numero;
    }
    if (telefone.length < 12 || telefone.length > 13) return json({ ok: false, etapa: "mensagem", erro: "Telefone inválido." });
    const resultado = await enviar(telefone, mensagem, status);
    return json({ ...resultado, numero });
  } catch (e) {
    return json({ ok: false, etapa: "mensagem", erro: (e as Error).message });
  }
});
