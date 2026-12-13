package app.lovable.playermusic;

import android.Manifest;
import android.content.Intent;
import android.os.Build;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;

/** Ponte entre o player (página) e o serviço de mídia nativo. */
@CapacitorPlugin(name = "MediaPlayback", permissions = { @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS }) })
public class MediaPlaybackPlugin extends Plugin {
    static MediaPlaybackPlugin instance;

    @Override
    public void load() { instance = this; }

    /** Retorna false quando a página não está viva para receber o comando. */
    static boolean emit(String action) { return emit(action, -1); }

    static boolean emit(String action, long positionMs) {
        MediaPlaybackPlugin p = instance;
        if (p == null || p.getBridge() == null) return false;
        JSObject o = new JSObject();
        o.put("action", action);
        if (positionMs >= 0) o.put("position", positionMs / 1000.0);
        // retainUntilConsumed: entrega o comando mesmo se o ouvinte estiver sendo recriado.
        p.notifyListeners("action", o, true);
        return true;
    }

    @Override
    protected void handleOnDestroy() {
        if (instance == this) instance = null;
        // Página encerrada: sem ela não há áudio nem quem obedeça aos botões.
        if (MediaPlaybackService.running) getContext().stopService(new Intent(getContext(), MediaPlaybackService.class));
    }

    @PluginMethod
    public void update(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 33 && getPermissionState("notifications") != com.getcapacitor.PermissionState.GRANTED) {
            requestPermissionForAlias("notifications", call, "afterPermission");
            return;
        }
        startService(call);
    }

    @com.getcapacitor.annotation.PermissionCallback
    private void afterPermission(PluginCall call) {
        // Sem permissão de notificação o Android 13+ ainda mantém a sessão de mídia
        // (tela bloqueada/painel rápido), só a notificação comum fica oculta.
        startService(call);
    }

    private void startService(PluginCall call) {
        Intent i = new Intent(getContext(), MediaPlaybackService.class);
        i.setAction(MediaPlaybackService.ACTION_UPDATE);
        i.putExtra("title", call.getString("title", "Player Music"));
        i.putExtra("artist", call.getString("artist", ""));
        i.putExtra("album", call.getString("album", ""));
        i.putExtra("artworkBase64", call.getString("artworkBase64", ""));
        i.putExtra("artworkMime", call.getString("artworkMime", "image/jpeg"));
        i.putExtra("playing", Boolean.TRUE.equals(call.getBoolean("isPlaying", false)));
        i.putExtra("position", (long) (call.getDouble("position", 0.0) * 1000));
        i.putExtra("duration", (long) (call.getDouble("duration", 0.0) * 1000));
        try {
            ContextCompat.startForegroundService(getContext(), i);
            call.resolve();
        } catch (RuntimeException e) {
            // Android 12+ bloqueia iniciar serviço em primeiro plano a partir do segundo plano.
            call.reject("Não foi possível iniciar o serviço de mídia: " + e.getMessage());
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        if (MediaPlaybackService.running) getContext().stopService(new Intent(getContext(), MediaPlaybackService.class));
        call.resolve();
    }
}
