# tools/

Pasta reservada para utilitários de apoio ao projeto (scripts, conversores,
geradores). Pode ficar vazia — o app não depende dela para rodar.

Ideias de utilitários que podem morar aqui no futuro:

- `exportar-backup.mjs` — gerar um backup JSON de exemplo para testes.
- `converter-txt.mjs` — converter um backup antigo em `.txt` para o formato
  JSON atual (o app não importa mais `.txt`).
- `gerar-icone.mjs` — gerar os ícones/PWA a partir de um SVG.

Nenhum arquivo desta pasta é empacotado no build (`vite build` só usa
`index.html` e `src/`).
