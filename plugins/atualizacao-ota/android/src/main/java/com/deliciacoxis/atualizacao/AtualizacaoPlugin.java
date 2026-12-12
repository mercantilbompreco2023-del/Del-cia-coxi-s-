package com.deliciacoxis.atualizacao;

import android.app.Activity;
import android.content.Context;
import android.content.SharedPreferences;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Atualizacao automatica (OTA) das telas do aplicativo.
 *
 * Como funciona:
 *  - O HTML chama verificar({versao}) ao abrir (so no Android).
 *  - O plugin consulta https://delicia-coxis-loja.pages.dev/versao.json
 *  - Se houver versao maior, baixa atualizacao.html, confere tamanho e
 *    SHA-256, guarda em files/ota/v<N>/index.html e responde acao=aplicar.
 *  - O HTML mostra "Atualizando o aplicativo..." e chama aplicar(), que
 *    aponta o servidor local do Capacitor para a pasta baixada (persistido
 *    em CapWebViewSettings, o mesmo mecanismo do plugin WebView) e recarrega.
 *  - O HTML novo chama confirmar({versao}) ao carregar. Se ele nao confirmar
 *    em 2 aberturas do aplicativo, o plugin volta sozinho para o HTML
 *    embutido no APK e marca aquela versao como quebrada (nunca tenta de novo).
 *  - Offline, erro de rede, hash errado ou versao igual/menor: nada muda,
 *    o aplicativo abre com a versao que ja tinha.
 */
@CapacitorPlugin(name = "Atualizacao")
public class AtualizacaoPlugin extends Plugin {

    private static final String PREFS = "DeliciaOta";
    private static final String WEBVIEW_PREFS = "CapWebViewSettings";
    private static final String CAP_SERVER_PATH = "serverBasePath";
    private static final String BASE = "https://delicia-coxis-loja.pages.dev/";
    private static final long MAX_BYTES = 25L * 1024 * 1024;

    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private File dirVersao(int versao) {
        return new File(new File(getContext().getFilesDir(), "ota"), "v" + versao);
    }

    private File arquivoVersao(int versao) {
        return new File(dirVersao(versao), "index.html");
    }

    /**
     * Roda a cada abertura do aplicativo (antes da pagina carregar).
     * Se uma versao aplicada nao confirmou que carregou em 2 aberturas,
     * volta para o HTML embutido para nunca deixar o aplicativo quebrado.
     */
    @Override
    public void load() {
        try {
            SharedPreferences p = prefs();
            int pendente = p.getInt("versao_pendente", 0);
            if (pendente <= 0) return;
            int tentativas = p.getInt("tentativas", 0) + 1;
            if (tentativas >= 2) {
                p.edit()
                        .putInt("versao_quebrada", pendente)
                        .putInt("versao_pendente", 0)
                        .putInt("tentativas", 0)
                        .putInt("versao_baixada", 0)
                        .apply();
                SharedPreferences wp = getContext().getSharedPreferences(
                        WEBVIEW_PREFS, Activity.MODE_PRIVATE);
                wp.edit().remove(CAP_SERVER_PATH).apply();
                if (bridge != null) bridge.setServerAssetPath("public");
            } else {
                p.edit().putInt("tentativas", tentativas).apply();
            }
        } catch (Exception ignored) {}
    }

    /** O HTML que carregou avisa que esta vivo. */
    @PluginMethod
    public void confirmar(PluginCall call) {
        int versao = call.getInt("versao", 0);
        SharedPreferences p = prefs();
        SharedPreferences.Editor e = p.edit();
        int pendente = p.getInt("versao_pendente", 0);
        if (pendente > 0 && versao >= pendente) {
            e.putInt("versao_pendente", 0).putInt("tentativas", 0);
        }
        if (versao > p.getInt("versao_aplicada", 0)) {
            e.putInt("versao_aplicada", versao);
        }
        e.apply();
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    /** Consulta o servidor e baixa a versao nova, se houver. Nunca rejeita. */
    @PluginMethod
    public void verificar(final PluginCall call) {
        final int versaoJs = call.getInt("versao", 0);
        executor.execute(() -> {
            JSObject ret = new JSObject();
            ret.put("acao", "nenhuma");
            try {
                SharedPreferences p = prefs();
                int baixada = p.getInt("versao_baixada", 0);
                int quebrada = p.getInt("versao_quebrada", 0);

                // Ja baixou antes e ainda nao aplicou (ex.: fechou o app):
                // aplica a que esta guardada, sem baixar de novo.
                if (baixada > versaoJs && baixada != quebrada
                        && arquivoVersao(baixada).exists()) {
                    ret.put("acao", "aplicar");
                    ret.put("versao", baixada);
                    call.resolve(ret);
                    return;
                }

                JSONObject info = baixarJson(BASE + "versao.json");
                int versao = info.optInt("versao", 0);
                String sha = info.optString("sha256", "");
                long tamanho = info.optLong("tamanho", 0);
                String url = info.optString("url", "");
                int atual = Math.max(versaoJs, baixada);
                if (versao <= atual || versao == quebrada
                        || sha.length() != 64 || tamanho <= 0 || tamanho > MAX_BYTES
                        || !url.startsWith(BASE)) {
                    call.resolve(ret);
                    return;
                }

                File destino = arquivoVersao(versao);
                baixarEConferir(url, destino, sha, tamanho);

                p.edit().putInt("versao_baixada", versao).apply();
                limparVersoesAntigas(versao);
                ret.put("acao", "aplicar");
                ret.put("versao", versao);
                call.resolve(ret);
            } catch (Exception ex) {
                // Offline ou qualquer erro: mantem a versao atual, sem aviso.
                ret.put("erro", String.valueOf(ex.getMessage()));
                call.resolve(ret);
            }
        });
    }

    /** Troca para a versao baixada e recarrega o aplicativo. */
    @PluginMethod
    public void aplicar(PluginCall call) {
        try {
            SharedPreferences p = prefs();
            int baixada = p.getInt("versao_baixada", 0);
            File dir = dirVersao(baixada);
            if (baixada <= 0 || !arquivoVersao(baixada).exists()) {
                call.reject("Nenhuma atualizacao baixada.");
                return;
            }
            p.edit()
                    .putInt("versao_pendente", baixada)
                    .putInt("tentativas", 0)
                    .apply();
            SharedPreferences wp = getContext().getSharedPreferences(
                    WEBVIEW_PREFS, Activity.MODE_PRIVATE);
            wp.edit().putString(CAP_SERVER_PATH, dir.getAbsolutePath()).apply();
            JSObject ret = new JSObject();
            ret.put("aplicando", baixada);
            call.resolve(ret);
            bridge.setServerBasePath(dir.getAbsolutePath());
        } catch (Exception ex) {
            call.reject("Nao consegui aplicar a atualizacao: " + ex.getMessage());
        }
    }

    @PluginMethod
    public void estado(PluginCall call) {
        SharedPreferences p = prefs();
        JSObject ret = new JSObject();
        ret.put("versao_aplicada", p.getInt("versao_aplicada", 0));
        ret.put("versao_baixada", p.getInt("versao_baixada", 0));
        ret.put("versao_pendente", p.getInt("versao_pendente", 0));
        ret.put("versao_quebrada", p.getInt("versao_quebrada", 0));
        call.resolve(ret);
    }

    private JSONObject baixarJson(String url) throws Exception {
        HttpURLConnection c = abrir(url, 8000);
        try {
            if (c.getResponseCode() != 200) {
                throw new Exception("versao.json HTTP " + c.getResponseCode());
            }
            StringBuilder sb = new StringBuilder();
            try (BufferedReader r = new BufferedReader(new InputStreamReader(
                    c.getInputStream(), StandardCharsets.UTF_8))) {
                String linha;
                while ((linha = r.readLine()) != null) sb.append(linha);
            }
            return new JSONObject(sb.toString());
        } finally {
            c.disconnect();
        }
    }

    private void baixarEConferir(String url, File destino, String shaEsperado,
                                  long tamanhoEsperado) throws Exception {
        File dir = destino.getParentFile();
        if (!dir.exists() && !dir.mkdirs()) throw new Exception("sem pasta ota");
        File tmp = new File(dir, "index.html.tmp");
        HttpURLConnection c = abrir(url, 60000);
        try {
            if (c.getResponseCode() != 200) {
                throw new Exception("atualizacao HTTP " + c.getResponseCode());
            }
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            long total = 0;
            try (InputStream in = c.getInputStream();
                 FileOutputStream out = new FileOutputStream(tmp)) {
                byte[] buf = new byte[65536];
                int n;
                while ((n = in.read(buf)) != -1) {
                    total += n;
                    if (total > MAX_BYTES) throw new Exception("arquivo grande demais");
                    md.update(buf, 0, n);
                    out.write(buf, 0, n);
                }
            }
            if (total != tamanhoEsperado) {
                throw new Exception("tamanho diferente: " + total);
            }
            StringBuilder hex = new StringBuilder();
            for (byte b : md.digest()) hex.append(String.format("%02x", b));
            if (!hex.toString().equalsIgnoreCase(shaEsperado)) {
                throw new Exception("hash nao confere");
            }
            // Sanidade: precisa parecer o aplicativo de verdade.
            String texto = new String(lerTudo(tmp), StandardCharsets.UTF_8);
            if (!texto.contains("__OTA_VERSAO__") || !texto.contains("Coxi")
                    || !texto.trim().endsWith("</html>")) {
                throw new Exception("conteudo inesperado");
            }
            if (destino.exists() && !destino.delete()) {
                throw new Exception("nao consegui substituir");
            }
            if (!tmp.renameTo(destino)) throw new Exception("nao consegui gravar");
        } finally {
            c.disconnect();
            if (tmp.exists()) tmp.delete();
        }
    }

    private byte[] lerTudo(File f) throws Exception {
        try (FileInputStream in = new FileInputStream(f)) {
            byte[] dados = new byte[(int) f.length()];
            int lidos = 0;
            while (lidos < dados.length) {
                int n = in.read(dados, lidos, dados.length - lidos);
                if (n == -1) break;
                lidos += n;
            }
            return dados;
        }
    }

    private HttpURLConnection abrir(String url, int timeoutMs) throws Exception {
        String sep = url.contains("?") ? "&" : "?";
        HttpURLConnection c = (HttpURLConnection) new URL(
                url + sep + "t=" + System.currentTimeMillis()).openConnection();
        c.setConnectTimeout(8000);
        c.setReadTimeout(timeoutMs);
        c.setUseCaches(false);
        c.setRequestProperty("Cache-Control", "no-cache");
        c.setRequestProperty("User-Agent", "DeliciaCoxis-App");
        return c;
    }

    private void limparVersoesAntigas(int manter) {
        try {
            File ota = new File(getContext().getFilesDir(), "ota");
            File[] filhos = ota.listFiles();
            if (filhos == null) return;
            for (File f : filhos) {
                if (!f.getName().equals("v" + manter)) apagar(f);
            }
        } catch (Exception ignored) {}
    }

    private void apagar(File f) {
        if (f.isDirectory()) {
            File[] filhos = f.listFiles();
            if (filhos != null) for (File filho : filhos) apagar(filho);
        }
        f.delete();
    }
}
