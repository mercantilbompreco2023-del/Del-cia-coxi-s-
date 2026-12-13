package app.lovable.playermusic;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.os.SystemClock;
import android.support.v4.media.MediaMetadataCompat;
import android.support.v4.media.session.MediaSessionCompat;
import android.support.v4.media.session.PlaybackStateCompat;
import android.util.Base64;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.ServiceCompat;

/**
 * Serviço de mídia em primeiro plano: alimenta o cartão de mídia do painel rápido
 * e da tela bloqueada (MediaSession + MediaStyle) com capa, título, artista,
 * posição/duração e os botões anterior / tocar-pausar / próxima.
 * O áudio continua tocando no WebView; este serviço só espelha o estado e
 * repassa os comandos para a página.
 */
public class MediaPlaybackService extends Service {
    static final String ACTION_UPDATE = "pm.UPDATE";
    static final String ACTION_STOP = "stop";
    static final String CHANNEL = "player_music_playback";
    static final int NOTIFICATION_ID = 1;
    static volatile boolean running = false;

    private MediaSessionCompat session;
    private PowerManager.WakeLock wakeLock;
    private boolean foreground = false;

    // Último estado conhecido (usado para resposta imediata aos botões).
    private String title = "Player Music", artist = "", album = "";
    private boolean playing = false;
    private long duration = 0;
    private Bitmap artwork = null;
    private int artworkHash = 0;

    @Override
    public void onCreate() {
        super.onCreate();
        running = true;
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, "Reprodução", NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("Controles da música que está tocando");
            ch.setShowBadge(false);
            ch.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            getSystemService(NotificationManager.class).createNotificationChannel(ch);
        }
        session = new MediaSessionCompat(this, "PlayerMusic");
        Intent open = new Intent(this, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        session.setSessionActivity(PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT));
        session.setCallback(new MediaSessionCompat.Callback() {
            @Override public void onPlay() { command("play"); }
            @Override public void onPause() { command("pause"); }
            @Override public void onSkipToNext() { command("next"); }
            @Override public void onSkipToPrevious() { command("previous"); }
            @Override public void onStop() { command("pause"); }
            @Override public void onSeekTo(long pos) {
                if (MediaPlaybackPlugin.emit("seek", pos)) publish(pos);
            }
        });
        session.setActive(true);
        wakeLock = ((PowerManager) getSystemService(POWER_SERVICE)).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "PlayerMusic:playback");
        wakeLock.setReferenceCounted(false);
    }

    /** Repassa o comando à página; se ela não existir mais, encerra o cartão. */
    private void command(String action) {
        if (!MediaPlaybackPlugin.emit(action)) { shutdown(); return; }
        // Reflete play/pause imediatamente; a página confirma logo em seguida.
        if ("play".equals(action) || "pause".equals(action)) {
            playing = "play".equals(action);
            publish(currentPosition());
            PlayerMusicWidgetProvider.refresh(this, title, artist, playing);
        }
    }

    private long lastPos = 0, lastPosAt = 0;
    private long currentPosition() {
        if (!playing) return lastPos;
        long p = lastPos + (SystemClock.elapsedRealtime() - lastPosAt);
        return duration > 0 ? Math.min(p, duration) : p;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) { // reinício pelo sistema sem página: não deixa cartão órfão
            shutdown();
            return START_NOT_STICKY;
        }
        String a = intent.getAction();
        if (ACTION_STOP.equals(a)) {
            MediaPlaybackPlugin.emit("pause");
            shutdown();
            return START_NOT_STICKY;
        }
        if ("play".equals(a) || "pause".equals(a) || "next".equals(a) || "previous".equals(a)) {
            if (!foreground) publish(currentPosition()); // garante startForeground após startForegroundService
            command(a);
            return START_NOT_STICKY;
        }
        // Mídia via botões de fone/Bluetooth.
        if (Intent.ACTION_MEDIA_BUTTON.equals(a)) {
            androidx.media.session.MediaButtonReceiver.handleIntent(session, intent);
            if (!foreground) publish(currentPosition());
            return START_NOT_STICKY;
        }

        title = nonEmpty(intent.getStringExtra("title"), "Player Music");
        artist = nonEmpty(intent.getStringExtra("artist"), "");
        album = nonEmpty(intent.getStringExtra("album"), "");
        playing = intent.getBooleanExtra("playing", false);
        duration = Math.max(0, intent.getLongExtra("duration", 0));
        long pos = Math.max(0, intent.getLongExtra("position", 0));

        String artworkBase64 = intent.getStringExtra("artworkBase64");
        int hash = artworkBase64 == null ? 0 : artworkBase64.hashCode();
        if (hash != artworkHash) { // só decodifica quando a capa muda
            artworkHash = hash;
            artwork = decodeArtwork(artworkBase64);
        }

        session.setMetadata(new MediaMetadataCompat.Builder()
            .putString(MediaMetadataCompat.METADATA_KEY_TITLE, title)
            .putString(MediaMetadataCompat.METADATA_KEY_DISPLAY_TITLE, title)
            .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, artist)
            .putString(MediaMetadataCompat.METADATA_KEY_DISPLAY_SUBTITLE, artist)
            .putString(MediaMetadataCompat.METADATA_KEY_ALBUM, album)
            .putLong(MediaMetadataCompat.METADATA_KEY_DURATION, duration > 0 ? duration : -1)
            .putBitmap(MediaMetadataCompat.METADATA_KEY_ALBUM_ART, artwork)
            .putBitmap(MediaMetadataCompat.METADATA_KEY_ART, artwork)
            .putBitmap(MediaMetadataCompat.METADATA_KEY_DISPLAY_ICON, artwork)
            .build());
        PlayerMusicWidgetProvider.refresh(this, title, artist, playing);
        publish(pos);
        return START_NOT_STICKY;
    }

    /** Atualiza estado da sessão + notificação e o modo de primeiro plano. */
    private void publish(long pos) {
        lastPos = pos;
        lastPosAt = SystemClock.elapsedRealtime();
        session.setPlaybackState(new PlaybackStateCompat.Builder()
            .setActions(PlaybackStateCompat.ACTION_PLAY | PlaybackStateCompat.ACTION_PAUSE | PlaybackStateCompat.ACTION_PLAY_PAUSE
                | PlaybackStateCompat.ACTION_SKIP_TO_NEXT | PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS
                | PlaybackStateCompat.ACTION_SEEK_TO | PlaybackStateCompat.ACTION_STOP)
            .setState(playing ? PlaybackStateCompat.STATE_PLAYING : PlaybackStateCompat.STATE_PAUSED, pos, playing ? 1f : 0f, lastPosAt)
            .build());

        Notification n = buildNotification();
        if (!foreground) {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, n, Build.VERSION.SDK_INT >= 29 ? ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK : 0);
            foreground = true;
        } else {
            try { NotificationManagerCompat.from(this).notify(NOTIFICATION_ID, n); } catch (SecurityException ignored) { /* sem permissão de notificação */ }
        }
        // CPU acordada enquanto toca (inclui a troca entre faixas com tela apagada);
        // pausado, libera bateria mas mantém o cartão para retomar.
        if (playing) { if (!wakeLock.isHeld()) wakeLock.acquire(6 * 60 * 60 * 1000L); }
        else if (wakeLock.isHeld()) wakeLock.release();
    }

    private Notification buildNotification() {
        return new NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(artist)
            .setSubText(album.isEmpty() ? null : album)
            .setLargeIcon(artwork)
            .setContentIntent(session.getController().getSessionActivity())
            .setDeleteIntent(pi(ACTION_STOP, 4))
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setCategory(NotificationCompat.CATEGORY_TRANSPORT)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setSilent(true)
            .setOngoing(playing)
            .addAction(android.R.drawable.ic_media_previous, "Anterior", pi("previous", 1))
            .addAction(playing ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play, playing ? "Pausar" : "Tocar", pi(playing ? "pause" : "play", 2))
            .addAction(android.R.drawable.ic_media_next, "Próxima", pi("next", 3))
            .setStyle(new androidx.media.app.NotificationCompat.MediaStyle()
                .setMediaSession(session.getSessionToken())
                .setShowActionsInCompactView(0, 1, 2)
                .setShowCancelButton(true)
                .setCancelButtonIntent(pi(ACTION_STOP, 4)))
            .build();
    }

    private static Bitmap decodeArtwork(String b64) {
        if (b64 == null || b64.isEmpty() || b64.length() > 1400000) return null;
        try {
            byte[] bytes = Base64.decode(b64, Base64.DEFAULT);
            BitmapFactory.Options o = new BitmapFactory.Options();
            o.inJustDecodeBounds = true;
            BitmapFactory.decodeByteArray(bytes, 0, bytes.length, o);
            int sample = 1;
            while (Math.max(o.outWidth, o.outHeight) / sample > 1024) sample *= 2;
            o = new BitmapFactory.Options();
            o.inSampleSize = sample;
            return BitmapFactory.decodeByteArray(bytes, 0, bytes.length, o);
        } catch (RuntimeException e) { return null; }
    }

    private static String nonEmpty(String v, String fallback) { return v == null || v.isEmpty() ? fallback : v; }

    private PendingIntent pi(String action, int code) {
        Intent i = new Intent(this, MediaPlaybackService.class).setAction(action);
        return PendingIntent.getService(this, code, i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private void shutdown() {
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
        foreground = false;
        stopSelf();
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        // App removido dos recentes: o WebView morre junto, então o cartão não teria controle.
        shutdown();
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        running = false;
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        if (session != null) { session.setActive(false); session.release(); }
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
