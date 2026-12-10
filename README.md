# Delícia Coxi's — aplicativo sem banco de dados

Aplicativo da Delícia Coxi's (Mucajaí): cardápio do cliente + painel ADM,
tudo em um único arquivo HTML, sem banco de dados (dados só no celular).

- `www/index.html` — aplicativo completo (o arquivo original é
  `adm-delicia-coxis.html`; aqui ele vai como `index.html`).
- Entrada do ADM: toque longo na logo do topo, depois login + senha
  (definidos em Ajustes > Login do ADM / Senha do ADM).
- Build do APK: GitHub Actions (`.github/workflows/build-apk.yml`).
  O APK sai como artefato da execução e também é publicado em
  `releases/` na branch `main` (em partes base64, por limite de API).
