package com.deliciacoxis.robovoz;

import android.Manifest;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import java.util.ArrayList;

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
 */
@CapacitorPlugin(
        name = "RoboVoz",
        permissions = {
                @Permission(alias = "microfone", strings = { Manifest.permission.RECORD_AUDIO }),
                @Permission(alias = "notificacao", strings = { Manifest.permission.POST_NOTIFICATIONS })
        }
)
public class RoboVozPlugin extends Plugin {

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
