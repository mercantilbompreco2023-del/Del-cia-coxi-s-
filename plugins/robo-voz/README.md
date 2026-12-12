# robo-voz — robozinho com tela bloqueada

Plugin local do Capacitor (sem editar o workflow, que só muda pela web):
o `cap add android` + `cap sync` do build descobre este plugin pela chave
`capacitor.android.src` do package.json, inclui no Gradle e mescla o
AndroidManifest (permissões + serviço). Validado localmente em 2026-12-11:
`npm ci` + `cap add android` + `cap sync android` lista
"robo-voz@1.0.0", gera `include ':robo-voz'` e registra
`com.deliciacoxis.robovoz.RoboVozPlugin` em capacitor.plugins.json.

## Como funciona
- Botão no painel do robozinho (ADM): "Ouvir com tela bloqueada (APK)"
  chama `Capacitor.Plugins.RoboVoz.iniciar()/parar()/estado()`.
- `RoboVozService`: foreground service tipo `microphone`, notificação fixa
  "Robozinho Delícia ouvindo", SpeechRecognizer pt-BR em loop reiniciando,
  frase "Olá, Delícia!" (e "Oi/Ei, Delícia"), TTS pt-BR voz feminina quando
  o aparelho tem.
- Comando "estoque": REST anon do Supabase (catálogo público, chave
  publishable já embutida no HTML). Pedidos/vendas/encomendas: responde
  falado que precisa abrir o aplicativo (login) — sem guardar senha/token
  no código nativo e sem inventar número. "Olá, Delícia, parar" desliga.

## Limitações reais
- Reconhecimento contínuo usa internet (serviço do Google) e gasta bateria;
  é pra ligar quando quiser, não o dia todo.
- Android pode matar o serviço em aparelhos com economia agressiva; a
  notificação fixa reduz isso, não elimina. Se ele parar, religa no botão.
- Permissão de microfone precisa ser aceita pelo dono na primeira vez;
  notificação fixa aparece enquanto estiver ouvindo (obrigatória).
- Pode ouvir o "bip" do reconhecimento em alguns aparelhos e a frase pode
  falhar com barulho/TV; tela bloqueada funciona, aplicativo forçado a
  fechar nas configurações mata o serviço.

## Pra gerar o APK (quando o dono avisar)
Push no repo mercantilbompreco2023-del/Del-cia-coxi-s- (um commit por
chamada, pausas ~20s, só o run final tem o APK completo):
1. package.json + package-lock.json + plugins/robo-voz/** (arquivos pequenos, uma chamada)
2. www/index.html.part03 … part07 (HTML mudou a partir do byte ~3,17 MB)
Depois baixar o APK do run final, verify-apk.py, e testar no celular:
instalar (backup antes, desinstalar antigo), ADM → robozinho → "Ouvir com
tela bloqueada" → aceitar microfone → bloquear a tela → "Olá, Delícia!" →
"como está o estoque?".
