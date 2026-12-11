# Órbita — Controle de ponto

Aplicativo de controle de ponto recriado a partir da engenharia reversa do
aplicativo de controle de ponto com visual e regras iguais aos da plataforma Órbita do usuário. É uma recriação própria, com estrutura e visual próprios — não é uma cópia do aplicativo original que serviu de inspiração.

> **Sem servidor, sem login, sem conta.** Os dados ficam salvos só no
> navegador de quem abre o app (localStorage). Cada pessoa tem os seus dados.
>
> O nome visível do app é **Órbita**. O pacote Android usado no APK é
> `com.ageu.punchin`, para instalar ao lado do aplicativo original.

## O que ele faz

- **Abertura zerada:** se não houver empresa configurada, a primeira tela é
  a configuração **“Sua empresa”** — nome da empresa (obrigatório), cargo
  (opcional), escala de trabalho (**Manual / 5x2 / 6x1 / 12x36**), carga
  horária com digitação da direita para a esquerda (1200 vira 12:00),
  entrada prevista, intervalo, tolerância, saldo inicial do banco e dia de
  referência para 6x1 e 12x36. Só depois de concluir aparece a tela Hoje.
- **Hoje:** seletor de dia com setas (“Qua, 9 de Dezembro”), relógio ao vivo, botão amarelo **“Bater ponto”** com digital que abre o Novo registro com o horário atual, resumo (Trabalhado, Saldo do dia, Saldo total, Horas extras), texto “Carga esperada hoje: … · folga automática da escala · período em andamento” e sugestões de batidas apagadinhas, com a próxima batida primeiro. O botão **“+ Batida manual”** é roxo.
- **Novo registro:** 4 tipos de batida (entrada, intervalo, volta, saída),
  seletor de hora com −/+ (passos de 5 min), “Do dia seguinte”, anexar foto,
  tag, “Obter localização” (GPS de verdade), nome do local e descrição
  (0/200). Sem espaço de anúncio.
- **Intervalo e volta são opcionais:** só entrada + saída já conta o período
  inteiro como trabalhado, sem desconto. Com as 4 batidas, o intervalo é
  descontado. Saldo dentro da tolerância conta como zero.
- **Calendário mensal:** deslize ou setas para trocar de mês; folgas
  automáticas da escala com selo laranja **“Folga”** (ícone de cama,
  retângulo de pontas redondas); bolinha **verde** (dia certo), **vermelha**
  (dia errado/inconsistente), **preta** (ainda sem batida / dia futuro) e
  **roxa** (dia abonado). Dia de hoje abonado fica com quadrado roxo,
  bolinha branca e letras/números brancos. Legenda completa e totais do mês.
- **Relatório:** espelho do mês dia a dia, totais, gráfico simples de horas
  por dia e exportação em Excel (`.xlsx`).
- **Ajustes:** só 3 cartões — **Configurar carga horária** (ícone de relógio amarelo), **Backup** (ícone de download roxo) e **Apagar registros** (ícone cinza). Cada um abre sua tela; o Voltar fica dentro do menu de 3 pontinhos. **Apagar registros apaga tudo** — batidas, marcações, fotos **e as configurações** (empresa, escala e carga) — e o app volta para a tela inicial de configuração “Sua empresa”, como na primeira abertura.
- **Backup em JSON:** “Exportar backup JSON” guarda **todo o banco de
  dados** — empresa, escalas, batidas, marcações e **fotos em base64**.
  “Importar backup JSON” restaura tudo, com confirmação. Guarde o arquivo
  no Google Drive para restaurar em outro aparelho. O Excel é só relatório,
  não é backup. Não há mais backup em `.txt`.

## Como instalar e rodar

Pré-requisitos: **Node.js 18+** e **npm**.

```bash
npm install     # instala as dependências (React, Vite, SheetJS)
npm run dev     # abre em http://localhost:5173
npm run build   # gera a versão pronta em dist/
npm run preview # serve a versão de produção localmente
```

## Como gerar o APK no GitHub Actions (build limpo, assinado)

O projeto usa Capacitor 7 (pacote `com.ageu.punchin`, versão 1.0.27,
versionCode 27). A pasta `android/` **não** é versionada: o workflow
`.github/workflows/build-apk.yml` gera ela no GitHub Actions com
`npx cap add android` e aplica versão + assinatura com
`tools/patch-android.js`. O workflow faz o build limpo na nuvem e
assina o APK com a mesma keystore fixa das versões 1.0.3–1.0.5 — por
isso o APK 1.0.27 instala por cima delas sem conflito de pacote.

1. Suba só os arquivos essenciais para o repositório (dá pelo upload
   web do GitHub, arquivo por arquivo): `package.json`,
   `package-lock.json`, `vite.config.ts`, `tsconfig.json`,
   `tsconfig.node.json`, `index.html`, `capacitor.config.ts`,
   `README.md`, `.gitignore`, `src/*`, `tools/*` e
   `.github/workflows/build-apk.yml`. Não suba a keystore nem senhas
   — o `.gitignore` já os exclui.
2. No repositório, vá em **Settings → Secrets and variables → Actions →
   New repository secret** e crie estes 4 secrets (só os nomes; os valores
   ficam só no GitHub):
   - `ANDROID_KEYSTORE_BASE64` — base64 da keystore fixa do Órbita
   - `ANDROID_KEY_ALIAS` — alias da chave
   - `ANDROID_KEYSTORE_PASSWORD` — senha da keystore
   - `ANDROID_KEY_PASSWORD` — senha da chave
3. Vá em **Actions → Build APK Órbita → Run workflow**.
4. Quando terminar, baixe o APK em **Artifacts → Orbita-1.0.27-apk**
   (`app-release.apk`).

## Backup no Google Drive (1.0.19)

Em Ajustes → Backup, a seção “Backup na nuvem (Google Drive)” salva o
backup JSON na pasta oculta appDataFolder do Google Drive da própria
pessoa que conectou a conta (igual ao WhatsApp: cada um usa o próprio
Drive). Funciona com qualquer conta Google, sem lista de testes.

Como o login funciona: login NATIVO do Android, igual ao WhatsApp. Ao
tocar em "Conectar conta Google", o app abre o seletor de contas do
próprio sistema — as contas Google já no aparelho e "Adicionar conta".
Nada de navegador, nada de digitar e-mail/senha. O login é feito pelo
plugin local `orbita-google-auth` (plugins/orbita-google-auth), com
Google Play Services: o GoogleSignIn pede o e-mail e o escopo do Drive, e
o token é pedido com GoogleAuthUtil.getToken já com o escopo do Drive —
por isso o token devolvido inclui
"https://www.googleapis.com/auth/drive.appdata". O plugin de login do
Google (@codetrix-studio / fork @WMOH-DEV) NÃO serve para o Drive: o
token que ele devolve no Android tem só os escopos "profile email" e as
chamadas ao Drive voltam 403. O fluxo PKCE no navegador, usado na 1.0.18,
foi substituído pelo login nativo na 1.0.19: o esquema do pacote como
endereço de retorno era recusado pelo Google com "Erro 400:
invalid_request" (testado em 10/12/2026). Tokens ficam só em memória — ao
fechar o app, é preciso conectar de novo; no aparelho só ficam o e-mail e
a data do último backup.

Cadastro no Google Cloud já feito (2026-12-10) e em produção:

1. Projeto "Orbita" (ID `impactful-veld-517320-a9`), tela de consentimento
   OAuth em modo de produção (aberta, sem lista de testes — qualquer conta
   Google entra), Drive API ativada.
2. Cliente OAuth do tipo **Android** no mesmo projeto (pacote
   `com.ageu.punchin` + SHA-1 da keystore de release): é conferido pelo
   próprio Play Services na hora do login, por isso nenhum Client ID vai
   no código do app. O Client ID Web do mesmo projeto
   (`257791553870-dbrpnu4cuo4vj922eap6fdlvci52sn4q.apps.googleusercontent.com`)
   não é mais usado pelo app.

Depois disso, a verificação do OAuth pelo Google (para tirar o aviso de
"app não verificado" no login) é um passo à parte, com a política de
privacidade pública e um vídeo do fluxo funcionando.

## Novidades da 1.0.31

- **Intervalo não batido desconta automaticamente:** sem batida de intervalo, o app desconta sozinho a duração configurada do intervalo (60 min no hospital) — um plantão 06:00–18:00 sem intervalo agora fecha em 11:00, saldo 0, em vez de contar 12:00 e gerar +1:00 de extra. Não há pergunta todo dia nem dia pendente por isso: o padrão é presumir o intervalo tirado. O aviso continua, agora informando que o intervalo foi descontado automaticamente.
- **"Trabalhei direto sem intervalo" (só como exceção):** no dia, um toque marca que o intervalo não foi tirado — a marcação é por dia, editável (tocar de novo desmarca) e fica guardada no backup JSON. Nesse dia não se desconta nada: 06:00–18:00 direto dá 12:00 trabalhados, e o período suprimido vira a rubrica separada **"Indenização de intervalo (art. 71, § 4º)"** — 1:00 com +50% em dinheiro, fora do banco de horas e das horas extras (CLT art. 71, § 4º: natureza indenizatória, sem reflexos; o app não calcula valor em R$, porque não guarda salário-hora). A extra só conta o que passar do plantão inteiro (carga líquida + intervalo: 12:00 na 12x36) — o minuto suprimido nunca é contado duas vezes.
- **Intervalo parcial:** desconta só o que foi batido e indeniza só o que faltou — ex.: 30 min tirados de 60 min devidos geram 30 min de indenização. Até 5 min suprimidos no total, nada é devido (Tema 14 do TST). Marcar "Trabalhei direto" num dia com intervalo parcial indeniza só o restante.
- **Rubrica no dia, no mês e no relatório:** a indenização aparece no dia (quando há), no total do mês no Calendário e no Relatório (cartão, espelho do mês, CSV e Excel, na aba Resumo) — sempre separada do saldo, do banco e das extras. O dia em andamento continua provisório, com saldo/extra/indenização em zero até a saída.
- **Bateria de testes ampliada:** grupo R com os casos da 1.0.31 (desconto automático nas 4 escalas, "trabalhei direto" com e sem extra, parcial 30/54/55 min, tolerância de 5 min, limite mínimo sem tocar na indenização, folga trabalhada, validação do backup com os dias marcados) e atualização dos casos antigos que mudaram com o desconto automático — todos passando.

## Novidades da 1.0.30

- **Plantão em andamento não conta mais hora extra (A0):** enquanto não há saída, o trabalhado aparece como provisório ("Trabalhado · provisório") e o saldo do dia, as horas extras e o descartado ficam em 0:00 — a extra só nasce quando a saída é batida. O mesmo dia mostra os mesmos valores em Hoje, Calendário, Relatório, CSV e Excel. O caso do print (entrada 06:00 às 17:50, sem saída) agora mostra 11:50 provisórios e 0:00 de extra.
- **Carga líquida na 12x36 (A1):** a carga guardada passa a ser a líquida (11:00) e o período do plantão (12:00) fica guardado separado. Um plantão 06:00–18:00 com intervalo batido fecha em zero — antes debitava −1:00 por plantão. Quem já tinha a carga em 12:00 é migrado sozinho na abertura (período 12:00, líquida 11:00); quem já tinha ajustado para 11:00 continua igual. O padrão ao trocar para a 12x36 passa a ser 11:00 líquidas, período 12:00. O aviso "A carga não fecha" e o resumo do dia passam a comparar com a carga líquida.
- **Aviso de intervalo não batido:** dia fechado sem batida de intervalo mostra "Intervalo não batido — confira se tirou o intervalo antes de fechar o dia."; no dia em andamento, "Intervalo ainda não batido." O intervalo continua sem ser descontado nem presumido — o tratamento definitivo dele fica para uma próxima versão (resolvido na 1.0.31, acima).
- **Bateria de testes ampliada:** 199 casos (185 anteriores + 14 novos da Fase 1), todos passando, incluindo o caso do print, a migração da carga 12:00 → 11:00 e o limite mínimo 29 → 0, 30 → 30, 31 → 31.

## Novidades da 1.0.29

- **Correção do preenchimento da 5x2:** ao voltar para uma escala já visitada no mesmo formulário, o app restaurava a carga guardada mesmo quando ela era o padrão antigo — agora só restaura se a carga foi digitada como personalizada; se era padrão, preenche sempre o padrão vigente da data (EC 141/2026). A carga personalizada digitada continua sendo lembrada ao trocar de escala.
- **Digitar o padrão volta a ser padrão:** digitar um valor igual ao padrão vigente da escala (ex.: 848 na 5x2 hoje, que é 8:48) não marca mais a carga como personalizada — ela passa a acompanhar sozinha as mudanças da EC 141 (8:48 até 15/12/2026, 8:24 de 16/12/2026, 8:00 de 16/12/2027). Digitar um valor diferente do padrão continua personalizado.
- **Nota âmbar não sugere mais mudar a carga da 5x2/6x1:** quando a escala é 5x2 ou 6x1 e a carga é o padrão da escala, a nota do resumo do dia sugere ajustar só a saída, nunca a carga — para não induzir a digitar o líquido do dia como carga e travar a escala num valor personalizado. Na 12x36 ou com carga personalizada, a sugestão continua sendo ajustar a carga ou a saída.

## Novidades da 1.0.28

- **Novo layout da tela "Sua empresa":** a tela agora é organizada em 4 blocos — **Identificação** (nome, cargo e escala), **Seu horário** (carga, dia de referência, horários e intervalo), **Regras do dia** (tolerância e limite mínimo de hora extra) e **Começo** (contagem e saldo inicial). Cada bloco tem uma frase simples explicando o que é. O primeiro bloco se chama "Identificação" para não repetir o título da tela ("Sua empresa").
- **Saldo inicial escondido:** quem começa sem saldo anterior nem vê essa parte — ela fica atrás de "Tenho saldo anterior?", que só abre ao tocar, mostrando a explicação e os botões Positivo/Negativo ("Positivo = horas a seu favor. Negativo = horas que você deve.").
- **Resumo do dia:** em "Seu horário", o app mostra a conta do dia com os valores digitados (ex.: "06:00 às 18:00, menos 1h de intervalo = 11:00 trabalhados por dia.") e avisa em âmbar quando a conta não fecha com a carga, sugerindo o ajuste (carga para 11:00 ou saída para 19:00). É só exibição — nada muda sozinho.
- **Rótulos mais claros e Salvar fixo:** "Intervalo previsto" virou "Início do intervalo" e "Intervalo (min)" virou "Duração do intervalo (min)". O botão Salvar fica fixo no rodapé da tela, sempre visível. Nenhum campo foi removido e nenhum padrão mudou.

## Novidades da 1.0.27

- **Limite mínimo de hora extra por dia:** nova chavinha em "Sua empresa", logo abaixo da tolerância. Desligada, fica o padrão, sem limite (como antes). Ligada, aparece o campo para configurar o tempo mínimo, começando em 0:00 — cada empresa coloca o limite dela (o campo aceita de 0:00 a 2:00). A regra vale para o extra total do dia: se o extra for igual ou maior que o limite, conta tudo; se ficar abaixo, vira zero. Exemplo com 30 min: entrar 5:31 (29 min antes) não gera nada; entrar 5:30 (30 min) gera 30 min; entrar 5:29 (31 min) gera 31 min. O saldo negativo não muda, e a tela do dia avisa quando um extra foi descartado pelo limite ("X min de extra não contados (abaixo do limite de Y min)").

## Novidades da 1.0.26

- **Auditoria completa, 48 correções:** turno da meia-noite agora calcula (entrada 22:00 e saída 06:00 do dia seguinte contam 8:00 trabalhados num só dia, sem bolinha vermelha nos dois dias); importar backup JSON inválido é recusado e um registro corrompido não trava mais o app na abertura; o dia só conta como completo quando a última batida é a saída (só entrada + intervalo vira dia pendente, fora do banco); botão "Remover marcação" no dia, com confirmação, e aviso antes de marcar um dia que já tem batidas.
- **Saldo único e tolerância:** Hoje, mês e relatório passam a usar a mesma regra — dia de trabalho passado sem batida debita a carga, trabalho na folga soma como extra no banco, dias futuros ficam fora de todos os totais. A tolerância de 10 min passa a valer de verdade: saldo dentro da tolerância conta como zero (o formulário já prometia isso).
- **Campo de hora:** colar 0848 com o campo selecionado aplica o valor inteiro (8:48) em vez de corromper; backspace com 8:48 apaga o dígito das horas (vira 0:48); carga travada em no máximo 24:00; saldo inicial do banco aceita negativo (botão +/−) e até 99:59.
- **Backup e resto:** backup automático dispara ao ser ligado durante a sessão; restauração do Drive procura um arquivo válido (não só o mais recente) e o upload tem uma só trava contra corrida; legenda do calendário reescrita (verde = dia registrado corretamente, mesmo com saldo negativo); Excel unificado em 3 abas com nome datado e CSV com escape; menus fecham ao tocar fora; aviso "a carga não fecha" cobre turno noturno; "Novo registro" avisa perda de dados ao voltar.

## Novidades da 1.0.25

- **Campo de carga horária corrigido:** o campo de digitação da direita para a esquerda lia o texto já formatado da tela e corrompia os dígitos — digitar 800 virava 12:00, 848 virava 12:48 e 720 virava 11:20 (só 1200, o exemplo do texto de ajuda, funcionava). Agora o campo guarda os dígitos digitados: 800 vira 8:00, 848 vira 8:48, 720 vira 7:20 e 1200 continua 12:00. A correção vale para todos os campos desse tipo (carga do dia, carga por dia da semana no Manual e saldo inicial do banco de horas).
- **Troca de escala preenche a carga padrão:** ao trocar a escala, a carga do dia já vem com o valor padrão da nova escala (5x2 → 8:48, 6x1 → 7:20, 12x36 → 12:00). Antes, trocar de escala mantinha a carga da escala anterior (5x2 ficava com 12:00 da 12x36). Dá para editar depois.
- **Cargas 5x2 e 6x1 por data (EC 141/2026):** o dia passa a usar a carga padrão em vigor na sua data — 5x2: 8:48 até 15/12/2026, 8:24 de 16/12/2026 a 15/12/2027 e 8:00 depois; 6x1: 7:20, 7:00 e 6:40 nas mesmas datas. A redução nunca é retroativa: dias anteriores continuam com a carga da época. Se você digitar uma carga diferente no formulário, ela vira personalizada e vale para todos os dias.

## Novidades da 1.0.24

- **Botão "Conectar conta Google" destravado:** depois de desconectar, o botão voltava a ficar desabilitado para sempre (só remontando a tela ele funcionava). Agora o desconectar libera o botão na hora, igual aos outros botões do Drive.
- **Saldo negativo não é mais "inválido":** o dia com sequência de batidas correta mas saldo negativo (ex.: trabalhou menos que a carga) não é mais classificado como inválido nem ganha bolinha vermelha no calendário — o valor do saldo continua em vermelho, que é o sinal do débito. Bolinha vermelha só para sequência de batidas quebrada, batida faltando ou falta.
- **Aviso da carga 12x36:** na escala 12x36 com carga 12:00 e intervalo de 60 min, o máximo trabalhado é 11:00 e todo plantão ficava -1:00. A tela Hoje mostra um aviso único explicando isso, com o botão "Ajustar carga para 11:00" (muda a carga do dia de trabalho para 11:00 com um toque) e "Dispensar". A carga não é alterada sem o usuário pedir.
- **Aviso ao salvar a empresa:** ao salvar "Sua empresa" (primeira abertura ou Ajustes → Configurar carga horária), se entrada, intervalo e saída não fecharem com a carga, o app avisa antes de salvar ("o máximo trabalhado é 11:00, mas a carga é 12:00 — todo dia ficará -1:00") e deixa voltar e corrigir ou salvar mesmo assim. Funciona para qualquer escala.

## Novidades da 1.0.23

- **Drive sem conta:** na tela de Backup, quando não há conta conectada, aparece só o botão "Conectar conta Google" — os botões Salvar e Restaurar ficam escondidos até conectar.
- **Selo ✔️ verde e centralizado:** na tela "Backup restaurado" (e na "Tudo certo?"), o selo de confirmação agora é um círculo verde com o ✔ branco centralizado.
- **Um azul padrão (#0B5ED7):** todos os textos que eram azul-marinho escuro (#0b1c52) — rótulos das telas, tipo da batida, item ativo da navegação, títulos e traços do menu — passaram para o azul vivo da marca.
- **Sem sugestões de batidas:** a seção "Sugestões" saiu da tela do dia; para bater ponto, use o botão amarelo "Bater ponto · Entrada" ou o "+".

## Novidades da 1.0.22

- **"Obter localização" funcionando:** o botão do Novo registro agora usa o plugin de localização do Capacitor com a permissão do Android — se falhar (permissão negada ou localização desligada), mostra uma mensagem explicando o que verificar.
- **Ordem do backup na nuvem:** na tela de Backup, a seção do Google Drive ficou Salvar no Google Drive, Restaurar do Google Drive e Desconectar.
- **"Fazer backup" no menu de 3 traços:** o menu ganhou o item "Fazer backup" (primeiro da lista). Com a conta conectada, faz o backup no Drive na hora e mostra o status na barra superior; sem conta, abre a tela de Backup para conectar.
- **Apagar batida com confirmação:** em vez de tocar duas vezes ("Toque de novo para apagar"), agora abre um diálogo "Tem certeza que deseja apagar essa batida?" com os botões Sim e Não.

## Novidades da 1.0.21

- **Reconexão automática ao Drive:** ao abrir o app, ele reconecta sozinho à conta Google guardada, sem abrir o seletor de contas — a tela de Backup já abre conectada.
- **Backup automático (só com o app aberto):** em Ajustes → Backup, escolha Desativado, Diariamente, Semanalmente ou Mensalmente. Com o app aberto, o Órbita salva sozinho no Drive no intervalo escolhido e mostra o status na barra superior, entre o logo e o menu (girando + "Fazendo backup…", ✔ verde + "Backup feito às …", ou X vermelho + "Falha no backup" com ℹ para ver o erro). Não há serviço em segundo plano com o app fechado nesta versão.
- **Lembrete de backup:** se o Drive não estiver conectado e o automático estiver desligado, o app mostra um popup na tela Hoje (no máximo 3 vezes por semana) com "Ir ao backup" e "Cancelar".
- **Boas-vindas:** seta de Voltar na tela "Restaurar um backup?" e na "Sua empresa" (primeira abertura), e um "Pular" discreto na restauração. A tela "Restaurando backup…" ganhou um ícone animado de carregamento.
- **Ajustes:** "Configurar carga horária" saiu do menu de 3 traços (continua em Ajustes) e os 4 ícones das linhas de Ajustes ficaram com fundo azul #0B5ED7.
- **Tutorial "Como usar o backup"** reorganizado na ordem da aba Backup de hoje, com a seção nova do backup automático.

## Como publicar no GitHub Pages

1. Crie um repositório no GitHub (pode ser privado) e suba esta pasta:
   ```bash
   git init
   git add .
   git commit -m "Órbita"
   git branch -M main
   git remote add origin https://github.com/SEU-USUARIO/orbita.git
   git push -u origin main
   ```
   Não suba `node_modules/` nem `dist/` — o `.gitignore` já os exclui.
2. No GitHub, vá em **Settings → Pages → Build and deployment** e escolha
   **GitHub Actions**, ou use o fluxo “Static HTML” com a pasta `dist/`
   gerada por `npm run build`.
   - Como o `vite.config.ts` usa `base: './'`, o site funciona também em
     subpasta (`https://SEU-USUARIO.github.io/orbita/`).
3. Quem abrir o link usa a **sua própria cópia**: os dados ficam salvos no
   navegador de cada pessoa e não são compartilhados com ninguém.

> Para distribuir por arquivo único, rode `npm run build` e envie o
> `dist/index.html` com os arquivos de `dist/assets/`.

## Estrutura do projeto

```
orbita/
├── index.html          # página de entrada (Vite)
├── package.json        # dependências e scripts (npm install / dev / build)
├── package-lock.json   # versões exatas das dependências
├── tsconfig.json       # configuração do TypeScript
├── vite.config.ts      # configuração do Vite (base './' p/ GitHub Pages)
├── README.md           # este arquivo
├── src/
│   ├── main.tsx        # ponto de entrada do React
│   ├── App.tsx         # telas: Sua empresa, Hoje, Novo registro,
│   │                   # Calendário, Relatório, Ajustes e Backup
│   ├── ponto.ts        # regras de cálculo (carga, saldo, banco de horas,
│   │                   # folgas, bolinhas do calendário, sugestões)
│   ├── index.css       # tema da plataforma (fundo #f4f4f2, âmbar #ffc107, roxo #50409a, fonte Archivo)
│   └── vite-env.d.ts   # tipos do Vite
└── tools/
    └── README.md       # utilitários de apoio (pasta reservada)
```

## Privacidade

Não há conta, servidor ou envio de dados para lugar nenhum. Fotos,
localização e batidas ficam no aparelho. O backup JSON só sai do aparelho
quando **você** exporta o arquivo — e só volta quando **você** importa.
