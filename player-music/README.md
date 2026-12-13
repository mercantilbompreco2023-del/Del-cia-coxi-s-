# Player Music

Aplicativo web e Android (Capacitor) para ouvir músicas do próprio aparelho, organizar pastas/artistas/playlists e, opcionalmente, usar conta, cópia privada na nuvem, catálogo público administrado e playlist com IA.

Feito por Adevaldo Marques. Projeto conectado ao Lovable.

## Desenvolvimento

Requer Node.js/Bun.

```sh
bun install --frozen-lockfile
bun run dev
bun run test
bun run build
```

## Privacidade e direitos

- Uso local não exige conta; arquivos importados e preferências ficam no aparelho.
- Conta, nuvem, catálogo público, capas externas e IA são opcionais e usam internet quando acionados.
- Só importe ou publique músicas próprias ou licenciadas. Publicar no catálogo exige confirmação de direitos do administrador.
- Veja a página **Privacidade e termos** no aplicativo (`/privacidade`) e `docs/PLAYER-MUSIC.md`.

## Android

O APK usa os arquivos web compilados com Capacitor. Não aponte o APK para um site remoto sem revisar o impacto. Chaves de assinatura ficam fora do repositório e dos ZIPs de código.
