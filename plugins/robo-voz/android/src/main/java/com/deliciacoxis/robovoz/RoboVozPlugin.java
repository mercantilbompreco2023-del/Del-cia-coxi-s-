package com.deliciacoxis.robovoz;

import android.Manifest;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import java.util.ArrayList;
import java.util.Locale;
import java.util.Set;

import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.speech.tts.Voice;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * Ponte JS do robozinho: window.Capacitor.Plugins.RoboVoz
 * iniciar() pede microfone (e notificacao no Android 13+) e liga o servico
 * em segundo plano; parar() desliga; estado() diz se esta ouvindo.
 * falar()/pararFala(): TTS nativo pt-BR pro painel IA (o speechSynthesis
 * do WebView falha em silencio em varios aparelhos).
 */
@CapacitorPlugin(
        name = "RoboVoz",
        permissions = {
                @Permission(alias = "microfone", strings = { Manifest.permission.RECORD_AUDIO }),
                @Permission(alias = "notificacao", strings = { Manifest.permission.POST_NOTIFICATIONS })
        }
)
public class RoboVozPlugin extends Plugin {

    private TextToSpeech ttsPainel;
    private boolean ttsPainelPronto = false;
    private PluginCall falaPendente;
    private String textoPendente;
    private float velocidadePendente = 1.0f;
    private float volumePendente = 1.0f;
    private boolean masculinaPendente = false;

    @PluginMethod
    public void falar(final PluginCall call) {
        String texto = call.getString("texto", "");
        if (texto == null || texto.trim().isEmpty()) {
            call.reject("Texto vazio.");
            return;
        }
        Double vel = call.getDouble("velocidade", 1.0);
        Double vol = call.getDouble("volume", 1.0);
        velocidadePendente = (float) Math.max(0.5, Math.min(2.0, vel == null ? 1.0 : vel));
        volumePendente = (float) Math.max(0.0, Math.min(1.0, vol == null ? 1.0 : vol));
        masculinaPendente = "masculina".equals(call.getString("voz", "feminina"));
        textoPendente = texto;
        falaPendente = call;
        getActivity().runOnUiThread(() -> {
            if (ttsPainel == null) {
                ttsPainel = new TextToSpeech(getContext(), status -> {
                    if (status != TextToSpeech.SUCCESS || ttsPainel == null) {
                        if (falaPendente != null) falaPendente.reject("Voz do celular indisponivel.");
                        falaPendente = null;
                        return;
                    }
                    ttsPainel.setLanguage(new Locale("pt", "BR"));
                    ttsPainel.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                        @Override public void onStart(String id) {}
                        @Override public void onDone(String id) {
                            if (falaPendente != null) falaPendente.resolve(new JSObject());
                            falaPendente = null;
                        }
                        @Override public void onError(String id) {
                            if (falaPendente != null) falaPendente.reject("Erro na voz do celular.");
                            falaPendente = null;
                        }
                    });
                    ttsPainelPronto = true;
                    falarPendenteAgora();
                });
            } else if (ttsPainelPronto) {
                falarPendenteAgora();
            }
            // Se ainda inicializando, onInit chama falarPendenteAgora().
        });
    }

    private void falarPendenteAgora() {
        if (ttsPainel == null || !ttsPainelPronto || textoPendente == null) return;
        try {
            Set<Voice> vozes = ttsPainel.getVoices();
            if (vozes != null) {
                for (Voice v : vozes) {
                    String nome = v.getName() == null ? "" : v.getName().toLowerCase(Locale.ROOT);
                    boolean ptBr = v.getLocale() != null
                            && "pt".equals(v.getLocale().getLanguage())
                            && "BR".equalsIgnoreCase(v.getLocale().getCountry());
                    boolean combina = masculinaPendente
                            ? (nome.contains("male") && !nome.contains("female"))
                                || nome.contains("antonio") || nome.contains("daniel")
                            : nome.contains("female") || nome.contains("maria")
                                || nome.contains("luciana") || nome.contains("francisca")
                                || nome.contains("camila") || nome.contains("pt-br-x-afs");
                    if (ptBr && combina && !v.isNetworkConnectionRequired()) {
                        ttsPainel.setVoice(v);
                        break;
                    }
                }
            }
        } catch (Exception ignored) {}
        ttsPainel.setPitch(masculinaPendente ? 0.85f : 1.1f);
        ttsPainel.setSpeechRate(velocidadePendente);
        Bundle params = new Bundle();
        params.putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, volumePendente);
        int r = ttsPainel.speak(textoPendente, TextToSpeech.QUEUE_FLUSH, params, "painel-ia");
        textoPendente = null;
        if (r == TextToSpeech.ERROR && falaPendente != null) {
            falaPendente.reject("Erro na voz do celular.");
            falaPendente = null;
        }
    }

    @PluginMethod
    public void pararFala(PluginCall call) {
        try { if (ttsPainel != null) ttsPainel.stop(); } catch (Exception ignored) {}
        if (falaPendente != null) { falaPendente.resolve(new JSObject()); falaPendente = null; }
        textoPendente = null;
        call.resolve(new JSObject());
    }


    @PluginMethod
    public void iniciar(PluginCall call) {
        if (getPermissionState("microfone") != PermissionState.GRANTED) {
            requestPermissionForAlias("microfone", call, "microfoneCallback");
            return;
        }
        ligar(call);
    }

    @PermissionCallback
    private void microfoneCallback(PluginCall call) {
        if (getPermissionState("microfone") == PermissionState.GRANTED) {
            ligar(call);
        } else {
            call.reject("Permissao de microfone negada. Sem ela o robozinho nao escuta.");
        }
    }

    private void ligar(PluginCall call) {
        // Notificacao fixa e obrigatoria pro servico; pede sem travar se negar
        // (no Android 13+ sem permissao ela fica escondida, mas o servico roda).
        if (Build.VERSION.SDK_INT >= 33
                && getPermissionState("notificacao") != PermissionState.GRANTED) {
            try {
                requestPermissionForAlias("notificacao", call, "notificacaoCallback");
                return;
            } catch (Exception ignored) {}
        }
        comecarServico(call);
    }

    @PermissionCallback
    private void notificacaoCallback(PluginCall call) {
        comecarServico(call);
    }

    private void comecarServico(PluginCall call) {
        try {
            Intent intent = new Intent(getContext(), RoboVozService.class);
            if (Build.VERSION.SDK_INT >= 26) {
                getContext().startForegroundService(intent);
            } else {
                getContext().startService(intent);
            }
            JSObject ret = new JSObject();
            ret.put("ouvindo", true);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Nao consegui ligar o robozinho: " + e.getMessage());
        }
    }


    @PluginMethod
    public void ouvirUmaVez(final PluginCall call) {
        if (getPermissionState("microfone") != PermissionState.GRANTED) {
            requestPermissionForAlias("microfone", call, "microfoneCallback");
            return;
        }
        getActivity().runOnUiThread(() -> {
            try {
                final SpeechRecognizer sr = SpeechRecognizer.createSpeechRecognizer(getContext());
                Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
                intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
                intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, "pt-BR");
                intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
                sr.setRecognitionListener(new RecognitionListener() {
                    public void onReadyForSpeech(Bundle p) {}
                    public void onBeginningOfSpeech() {}
                    public void onRmsChanged(float r) {}
                    public void onBufferReceived(byte[] b) {}
                    public void onEndOfSpeech() {}
                    public void onError(int error) {
                        try { sr.destroy(); } catch (Exception ignored) {}
                        call.reject("Nao entendi. Tenta de novo.");
                    }
                    public void onResults(Bundle results) {
                        ArrayList<String> lista = results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
                        try { sr.destroy(); } catch (Exception ignored) {}
                        JSObject ret = new JSObject();
                        ret.put("texto", (lista != null && !lista.isEmpty()) ? lista.get(0) : "");
                        call.resolve(ret);
                    }
                    public void onPartialResults(Bundle p) {}
                    public void onEvent(int t, Bundle p) {}
                });
                sr.startListening(intent);
            } catch (Exception e) {
                call.reject("Microfone indisponivel: " + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void parar(PluginCall call) {
        try {
            getContext().stopService(new Intent(getContext(), RoboVozService.class));
        } catch (Exception ignored) {}
        JSObject ret = new JSObject();
        ret.put("ouvindo", false);
        call.resolve(ret);
    }

    @PluginMethod
    public void estado(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("ouvindo", RoboVozService.rodando);
        ret.put("microfone", getPermissionState("microfone") == PermissionState.GRANTED);
        call.resolve(ret);
    }
}
