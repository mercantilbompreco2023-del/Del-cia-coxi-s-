package com.deliciacoxis.robovoz;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.speech.tts.Voice;

import androidx.core.app.NotificationCompat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.text.Normalizer;
import java.util.ArrayList;
import java.util.Locale;
import java.util.Set;

/**
 * Robozinho Delicia Coxi's em segundo plano (tela bloqueada).
 *
 * Foreground service com notificacao fixa: escuta em loop (SpeechRecognizer
 * pt-BR, usa internet) a frase "Ola, Delicia!" e responde falando (TTS
 * pt-BR, voz feminina quando o aparelho tem). Comandos com dados publicos:
 * estoque (REST anon do Supabase, mesma chave publica do aplicativo).
 * Pedidos/vendas exigem login: sem guardar senha/token aqui, o robozinho
 * pede pra abrir o aplicativo em vez de inventar numero.
 */
public class RoboVozService extends Service implements RecognitionListener, TextToSpeech.OnInitListener {

    public static volatile boolean rodando = false;

    private static final String CANAL = "robozinho-delicia";
    private static final int NOTIF_ID = 4201;
    private static final String SB_URL = "https://mrnmnnsfuigpajvexgzr.supabase.co";
    // Chave anon/publishable: publica por desenho (a mesma embutida no HTML).
    private static final String SB_ANON = "sb_publishable_RMh3Cgz-t3_FNt-LAknvWg_uSmKvh2D";

    private final Handler handler = new Handler(Looper.getMainLooper());
    private SpeechRecognizer recognizer;
    private TextToSpeech tts;
    private boolean ttsPronto = false;
    private boolean falando = false;
    private boolean aguardandoComando = false;
    private long aguardandoAte = 0;
    private PowerManager.WakeLock wakeLock;

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        criarCanal();
        Notification notif = montarNotificacao();
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
            } else if (Build.VERSION.SDK_INT >= 29) {
                startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
            } else {
                startForeground(NOTIF_ID, notif);
            }
        } catch (Exception e) {
            stopSelf();
            return START_NOT_STICKY;
        }
        rodando = true;
        segurarWakeLock();
        if (tts == null) {
            tts = new TextToSpeech(this, this);
        }
        if (recognizer == null && SpeechRecognizer.isRecognitionAvailable(this)) {
            recognizer = SpeechRecognizer.createSpeechRecognizer(this);
            recognizer.setRecognitionListener(this);
        }
        agendarEscuta(400);
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        rodando = false;
        handler.removeCallbacksAndMessages(null);
        if (recognizer != null) {
            try { recognizer.destroy(); } catch (Exception ignored) {}
            recognizer = null;
        }
        if (tts != null) {
            try { tts.stop(); tts.shutdown(); } catch (Exception ignored) {}
            tts = null;
        }
        if (wakeLock != null && wakeLock.isHeld()) {
            wakeLock.release();
        }
        super.onDestroy();
    }

    private void segurarWakeLock() {
        try {
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            if (pm != null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "DeliciaCoxis:Robozinho");
                wakeLock.setReferenceCounted(false);
                wakeLock.acquire();
            }
        } catch (Exception ignored) {}
    }

    private void criarCanal() {
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm != null && nm.getNotificationChannel(CANAL) == null) {
                NotificationChannel canal = new NotificationChannel(
                        CANAL, "Robozinho Delícia", NotificationManager.IMPORTANCE_LOW);
                canal.setDescription("Robozinho ouvindo \"Olá, Delícia!\" em segundo plano");
                nm.createNotificationChannel(canal);
            }
        }
    }

    private Notification montarNotificacao() {
        Intent abrir = getPackageManager().getLaunchIntentForPackage(getPackageName());
        PendingIntent pi = null;
        if (abrir != null) {
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
            pi = PendingIntent.getActivity(this, 0, abrir, flags);
        }
        NotificationCompat.Builder b = new NotificationCompat.Builder(this, CANAL)
                .setSmallIcon(android.R.drawable.ic_btn_speak_now)
                .setContentTitle("Robozinho Delícia ouvindo")
                .setContentText("Fale \"Olá, Delícia!\" — toque pra abrir o aplicativo")
                .setOngoing(true)
                .setPriority(NotificationCompat.PRIORITY_LOW);
        if (pi != null) b.setContentIntent(pi);
        return b.build();
    }

    // ---------- Escuta em loop ----------

    private void agendarEscuta(long atrasoMs) {
        handler.postDelayed(this::ouvir, atrasoMs);
    }

    private void ouvir() {
        if (!rodando || recognizer == null || falando) {
            if (rodando) agendarEscuta(800);
            return;
        }
        Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, "pt-BR");
        intent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
        intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 3);
        // Pausas mais longas pra nao cortar a frase no meio.
        intent.putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 1800L);
        intent.putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 1800L);
        try {
            recognizer.startListening(intent);
        } catch (Exception e) {
            agendarEscuta(1500);
        }
    }

    @Override public void onReadyForSpeech(Bundle params) {}
    @Override public void onBeginningOfSpeech() {}
    @Override public void onRmsChanged(float rmsdB) {}
    @Override public void onBufferReceived(byte[] buffer) {}
    @Override public void onEndOfSpeech() {}
    @Override public void onEvent(int eventType, Bundle params) {}

    @Override
    public void onError(int error) {
        long atraso;
        switch (error) {
            case SpeechRecognizer.ERROR_NO_MATCH:
            case SpeechRecognizer.ERROR_SPEECH_TIMEOUT:
                atraso = 250;
                break;
            case SpeechRecognizer.ERROR_NETWORK:
            case SpeechRecognizer.ERROR_NETWORK_TIMEOUT:
            case SpeechRecognizer.ERROR_SERVER:
                atraso = 5000; // sem internet o reconhecimento nao funciona
                break;
            case SpeechRecognizer.ERROR_RECOGNIZER_BUSY:
                atraso = 1200;
                break;
            case SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS:
                stopSelf();
                return;
            default:
                atraso = 1000;
                break;
        }
        if (rodando) agendarEscuta(atraso);
    }

    @Override
    public void onPartialResults(Bundle partialResults) {
        // So reage no resultado final pra nao acordar com frase cortada.
    }

    @Override
    public void onResults(Bundle results) {
        ArrayList<String> textos = results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
        String ouvido = (textos != null && !textos.isEmpty()) ? textos.get(0) : "";
        tratarFala(ouvido);
        if (rodando && !falando) agendarEscuta(300);
    }

    // ---------- Frase de ativacao e comandos ----------

    static String normalizar(String s) {
        if (s == null) return "";
        String n = Normalizer.normalize(s.toLowerCase(Locale.ROOT), Normalizer.Form.NFD);
        return n.replaceAll("[^a-z0-9 ]", " ").replaceAll("\\s+", " ").trim();
    }

    private void tratarFala(String ouvido) {
        String texto = normalizar(ouvido);
        if (texto.isEmpty()) return;
        boolean chamou = texto.contains("ola delicia") || texto.contains("oi delicia")
                || texto.contains("ola delicias") || texto.contains("ei delicia");
        if (chamou) {
            String resto = texto.replace("ola delicias", "").replace("ola delicia", "")
                    .replace("oi delicia", "").replace("ei delicia", "").trim();
            if (resto.length() >= 3) {
                executarComando(resto);
            } else {
                aguardandoComando = true;
                aguardandoAte = System.currentTimeMillis() + 10000;
                falar("Oi! Estou aqui. Como posso ajudar com sua loja?");
            }
            return;
        }
        if (aguardandoComando && System.currentTimeMillis() <= aguardandoAte) {
            aguardandoComando = false;
            executarComando(texto);
        }
        // Fora da frase de ativacao, ignora tudo (conversa dos outros nao e comando).
    }

    private void executarComando(String comando) {
        if (comando.contains("estoque")) {
            falarEstoque();
        } else if (comando.contains("pedido") || comando.contains("venda")
                || comando.contains("fechamento") || comando.contains("encomenda")
                || comando.contains("pendente")) {
            falar("Pra pedidos, vendas e encomendas eu preciso do seu login, chefe. "
                    + "Abre o aplicativo que eu te mostro tudo certinho no painel.");
        } else if (comando.contains("parar") || comando.contains("desligar")
                || comando.contains("dormir")) {
            falar("Tá bom, chefe. Parando de ouvir. Me liga de novo no aplicativo quando quiser.");
            handler.postDelayed(this::stopSelf, 3500);
        } else if (comando.contains("ajuda") || comando.contains("o que voce faz")
                || comando.contains("que voce sabe")) {
            falar("Com a tela bloqueada eu escuto o Olá, Delícia, e respondo o estoque falando. "
                    + "Pedidos e vendas eu mostro no aplicativo, porque precisa do seu login.");
        } else {
            falar("Não entendi esse comando, chefe. Tenta falar: como está o estoque?");
        }
    }

    private void falarEstoque() {
        new Thread(() -> {
            String resposta;
            try {
                String url = SB_URL + "/rest/v1/produtos"
                        + "?select=nome,estoque,disponivel,controla_estoque,ativo"
                        + "&ativo=eq.true&controla_estoque=eq.true&order=nome";
                HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
                conn.setConnectTimeout(8000);
                conn.setReadTimeout(8000);
                conn.setRequestProperty("apikey", SB_ANON);
                conn.setRequestProperty("Authorization", "Bearer " + SB_ANON);
                StringBuilder sb = new StringBuilder();
                try (BufferedReader br = new BufferedReader(
                        new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                    String linha;
                    while ((linha = br.readLine()) != null) sb.append(linha);
                }
                JSONArray arr = new JSONArray(sb.toString());
                StringBuilder fala = new StringBuilder("Estoque agora, chefe: ");
                int itens = 0;
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject p = arr.getJSONObject(i);
                    String nome = p.optString("nome", "");
                    if (nome.toLowerCase(Locale.ROOT).contains("combo")) continue;
                    int qtd = p.optInt("estoque", 0);
                    if (itens > 0) fala.append(", ");
                    fala.append(nome).append(" ").append(qtd);
                    itens++;
                }
                resposta = itens > 0 ? fala.append(".").toString()
                        : "Não achei item com estoque controlado agora, chefe.";
            } catch (Exception e) {
                resposta = "Não consegui consultar o estoque agora, chefe. "
                        + "Confere a internet e tenta de novo.";
            }
            String textoFinal = resposta;
            handler.post(() -> falar(textoFinal));
        }).start();
    }

    // ---------- Voz (TTS pt-BR, feminina quando tiver) ----------

    @Override
    public void onInit(int status) {
        if (status != TextToSpeech.SUCCESS || tts == null) return;
        tts.setLanguage(new Locale("pt", "BR"));
        try {
            Set<Voice> vozes = tts.getVoices();
            if (vozes != null) {
                for (Voice v : vozes) {
                    String nome = v.getName() == null ? "" : v.getName().toLowerCase(Locale.ROOT);
                    boolean ptBr = v.getLocale() != null
                            && "pt".equals(v.getLocale().getLanguage())
                            && "BR".equalsIgnoreCase(v.getLocale().getCountry());
                    boolean feminina = nome.contains("female") || nome.contains("maria")
                            || nome.contains("luciana") || nome.contains("francisca")
                            || nome.contains("camila") || nome.contains("-a-")
                            || nome.contains("pt-br-x-afs") || nome.contains("pt-br-x-ptd");
                    if (ptBr && feminina && !v.isNetworkConnectionRequired()) {
                        tts.setVoice(v);
                        break;
                    }
                }
            }
        } catch (Exception ignored) {}
        tts.setPitch(1.1f);
        tts.setSpeechRate(1.0f);
        tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
            @Override public void onStart(String utteranceId) { falando = true; }
            @Override public void onDone(String utteranceId) {
                falando = false;
                if (rodando) agendarEscuta(300);
            }
            @Override public void onError(String utteranceId) {
                falando = false;
                if (rodando) agendarEscuta(500);
            }
        });
        ttsPronto = true;
    }

    private void falar(String texto) {
        if (tts == null || !ttsPronto) return;
        falando = true;
        // Para de ouvir enquanto fala, pra nao ouvir a propria voz.
        if (recognizer != null) {
            try { recognizer.cancel(); } catch (Exception ignored) {}
        }
        Bundle params = new Bundle();
        params.putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, 1.0f);
        tts.speak(texto, TextToSpeech.QUEUE_FLUSH, params, "robozinho");
    }
}
