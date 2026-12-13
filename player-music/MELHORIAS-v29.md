# Melhorias v29 — Player Music 1.25

O ZIP enviado com nome da Delícia Coxi's continha o projeto **Player Music** (web + Android/Capacitor), não a loja/JARVIS. As regras da loja não foram alteradas.

## Correções e melhorias
- Restaurada a tela `/auth`, que só redirecionava para o início: login por link no e-mail, senha, criar conta, recuperar senha, sair e retorno seguro somente para rota interna.
- Privacidade e termos atualizados com conta, nuvem, catálogo público, IA, capas externas, permissões Android, direitos do usuário e direitos autorais; link visível em Configurações.
- Publicar música para todos agora exige confirmar direitos/licença e valida tipo/extensão de áudio.
- Android: backup automático desativado, HTTP claro desativado e FileProvider restrito ao cache/arquivos compartilhados do próprio aplicativo.
- Corrigido botão dentro de botão na lista de músicas.
- Corrigidos CSS inválido, API depreciada de validação e pequenos avisos de código.
- Testes antigos corrigidos/atualizados e novos testes de privacidade/direitos.
- README, documentação, nome/versão do pacote e Android atualizados para 1.25 (versionCode 25).

## Verificação
- Testes: **77/77 aprovados** (16 arquivos).
- TypeScript: aprovado.
- Build de produção: aprovado.
- Lint completo ainda aponta principalmente formatação Prettier antiga do projeto; não foi feita reformatação geral para evitar alteração massiva sem necessidade.
- Não foi gerado APK nem publicada versão; teste em Android físico continua necessário para permissões, tela bloqueada e bateria.
