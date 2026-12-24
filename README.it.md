<div align="center">

<img src="docs/assets/banner.png" alt="ego lite" width="100%" />

**Il browser più veloce per automatizzare il web con gli agenti AI**

<a href="https://trendshift.io/repositories/42334?utm_source=repository-badge&amp;utm_medium=badge&amp;utm_campaign=badge-repository-42334" target="_blank" rel="noopener noreferrer"><img src="https://trendshift.io/api/badge/repositories/42334" alt="citrolabs%2Fego-lite | Trendshift" width="250" height="55"/></a>

<p>
  <a href="https://cdn.ego.app/setup/macos/arm64/egolite-Y7MbxKIuhzFB.dmg"><img src="https://img.shields.io/badge/Download-Apple%20Silicon-000000?style=for-the-badge&logo=apple&logoColor=white" alt="Download for Apple Silicon" /></a>
  <a href="https://cdn.ego.app/setup/macos/x64/egolite-Y7MbxKIuhzFB.dmg"><img src="https://img.shields.io/badge/Download-Intel-000000?style=for-the-badge&logo=apple&logoColor=white" alt="Download for Intel" /></a>
  <a href="https://cdn.ego.app/setup/windows/x64/egoliteSetup-Y7MbxKIuhzFB.exe"><img src="https://img.shields.io/badge/Download-Windows-000000?style=for-the-badge&logo=data:image/svg%2Bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI%2BPHBhdGggZmlsbD0iI2ZmZiIgZD0iTTAgMGgxMS4zNzd2MTEuMzcySDB6bTEyLjYyMyAwSDI0djExLjM3MkgxMi42MjN6TTAgMTIuNjIzaDExLjM3N1YyNEgwem0xMi42MjMgMEgyNFYyNEgxMi42MjN6Ii8%2BPC9zdmc%2B" alt="Download for Windows" /></a>
  <a href="https://discord.gg/5eGZVvHbTq"><img src="https://img.shields.io/badge/Discord-Join-5865F2?style=for-the-badge&logo=discord&logoColor=white" alt="Discord" /></a>
  <a href="https://x.com/ego_lite"><img src="https://img.shields.io/badge/Follow-%40ego__lite-000000?style=for-the-badge&logo=x&logoColor=white" alt="Follow @ego_lite on X" /></a>
  <a href="https://lite.ego.app/document/"><img src="https://img.shields.io/badge/Docs-lite.ego.app-1E90FF?style=for-the-badge&logo=gitbook&logoColor=white" alt="Docs" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-3DA639?style=for-the-badge" alt="License MIT" /></a>
</p>

<p>
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="README.ja.md">日本語</a> ·
  <a href="README.ko.md">한국어</a> ·
  <a href="README.pt.md">Português</a> ·
  <a href="README.es.md">Español</a> ·
  <a href="README.fr.md">Français</a> ·
  <b>Italiano</b> ·
  <a href="README.ru.md">Русский</a>
</p>

</div>

ego (lite) è un browser in cui tu e i tuoi agenti AI lavorate in parallelo. I tuoi agenti eseguono i propri task nel browser dentro Space separati — spazi di lavoro isolati dentro lo stesso browser — mentre tu continui a navigare nel tuo Space, così nessun agente ti porta mai via il browser. E l'automazione stessa termina più in fretta, con meno token.

Strumenti come browser-use e agent-browser sono un ponte verso il browser, non un browser: non ne hanno uno proprio, quindi devono pilotarne uno separato. Il risultato è che i tuoi dati di navigazione raramente arrivano intatti nel browser che l'agente pilota, la connessione è instabile e tu e l'agente finite per contendervi il controllo del browser. ego lite è un unico browser pensato fin dall'inizio per essere condiviso da entrambi. Nessuna configurazione extra, e l'agente raggiunge sempre i tuoi login e le tue schede reali tramite `ego-browser`.

## Demo

https://github.com/user-attachments/assets/ffe7954b-58ee-411e-b35d-ec30c58a08bc

## Avvio rapido

Oggi ego lite funziona su macOS e Windows, e Linux è nella [roadmap](https://lite.ego.app/roadmap).

### 1. Installa

Scegli la soluzione più adatta al tuo flusso di lavoro.

**1.1 Scarica l'app**

<a href="https://cdn.ego.app/setup/macos/arm64/egolite-Y7MbxKIuhzFB.dmg"><img src="https://img.shields.io/badge/⬇%20Apple%20Silicon-.dmg-000000?style=for-the-badge&logo=apple&logoColor=white" alt="Download ego lite for Apple Silicon" /></a>
<a href="https://cdn.ego.app/setup/macos/x64/egolite-Y7MbxKIuhzFB.dmg"><img src="https://img.shields.io/badge/⬇%20Intel-.dmg-000000?style=for-the-badge&logo=apple&logoColor=white" alt="Download ego lite for Intel" /></a>
<a href="https://cdn.ego.app/setup/windows/x64/egoliteSetup-Y7MbxKIuhzFB.exe"><img src="https://img.shields.io/badge/⬇%20Windows-.exe-000000?style=for-the-badge&logo=data:image/svg%2Bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI%2BPHBhdGggZmlsbD0iI2ZmZiIgZD0iTTAgMGgxMS4zNzd2MTEuMzcySDB6bTEyLjYyMyAwSDI0djExLjM3MkgxMi42MjN6TTAgMTIuNjIzaDExLjM3N1YyNEgwem0xMi42MjMgMEgyNFYyNEgxMi42MjN6Ii8%2BPC9zdmc%2B" alt="Download ego lite for Windows" /></a>

Fai clic per scaricare, poi apri il file e completa l'installazione. In entrambi i casi, ego lite aggiunge la skill `ego-browser` alla cartella delle skill di ogni agente sul tuo computer.

**1.2 Aggiungi la skill con npx**

Installa solo la skill `ego-browser`:

```bash
npx skills add citrolabs/ego-lite
```

La Skill usa lo strumento `js_repl` di ego-browser MCP quando è disponibile. Altrimenti, per le nuove attività locali, usa la CLI e ti aiuta a installare ego lite se necessario. Se la sandbox blocca la CLI, l’agente può configurare MCP nella stessa conversazione e riprendere l’attività. Potrebbe essere necessario ricaricare il client.

**1.3 Fai configurare tutto al tuo agente**

Incolla questo nel tuo agente:

```
Configura ego lite per me: https://github.com/citrolabs/ego-lite

Leggi `skills/ego-browser/references/install.md` e segui i passaggi per installare ego lite.
```

Al primo avvio ego lite ti fa una sola domanda: se migrare i tuoi dati di Chrome. Rispondi di sì e il tuo agente eredita i login, i cookie, le estensioni e i preferiti che hai già.

### 2. Prova il tuo primo task

Nella CLI del tuo agente digita `/ego-browser` seguito da uno spazio, poi descrivi a parole tue quello che vuoi:

```
ego-browser segui @ego_lite su x.com per me
```

L'agente usa la skill `ego-browser`, apre la pagina nel proprio Space, ne legge uno Snapshot — la rappresentazione testuale della pagina su cui il modello ragiona —, agisce sulla pagina e ti riporta il risultato, mentre le tue schede restano intatte.

I tuoi dati di navigazione, i cookie e tutto il resto che il browser contiene restano sul tuo dispositivo. ego lite limita volutamente la raccolta dati: solo semplici segnali di prodotto, per esempio se hai impostato o no ego lite come browser predefinito.

## Punti di forza di ego lite

| Funzionalità | Cosa fa |
|---|---|
| **Basato sul codice, non sulla CLI: task complessi più veloci e con meno token** | Le funzionalità che ego lite espone all'agente sono incapsulate in funzioni JavaScript che l'agente richiama direttamente. Così l'agente fa ciò che gli riesce meglio: scrivere codice. Condensa un task a più passaggi in un unico output, invece di restare bloccato nel ciclo "chiamo due comandi, guardo il risultato, ne chiamo altri due". Rispetto all'approccio CLI tradizionale, i flussi di lavoro complessi terminano molto più in fretta, con percentuali di successo più alte, molte meno tool call per task e un costo per task molto più basso. |
| **Uno Space dedicato per ogni agente** | ego lite assegna a ogni agente uno Space completamente isolato. Tu navighi in primo piano, il tuo agente lavora in background e non vi intralciate a vicenda. In qualsiasi momento vedi in quale Space sta lavorando un agente e, quando vuoi, puoi prenderne il controllo o fermarlo. |
| **I tuoi agenti lavorano in parallelo negli Space, workspace separati nello stesso browser** | Ogni Space ha il proprio agente AI o il proprio task, tutti in esecuzione contemporaneamente. Claude Code arricchisce 10 lead in 10 Space paralleli, mentre Codex raccoglie dati da 5 siti concorrenti in altri 5 Space. Non si scontrano né ti rubano le schede. Il mouse resta dove l'hai lasciato. |
| **Lo Snapshot di pagina più potente sul mercato** | Grazie a una personalizzazione a livello di motore del browser, ego lite produce gli Snapshot di pagina di qualità più alta, la rappresentazione su cui i modelli testuali si basano per "vedere" e agire su una pagina web. Gestisce in modo affidabile i casi più difficili, come gli iframe annidati in profondità, proprio dove gli altri approcci falliscono sistematicamente. |
| **Qualsiasi agente può guidarlo tramite `ego-browser`** | `ego-browser` è il livello di collegamento tra la CLI di qualsiasi agente (Claude Code, Codex, Cursor o una CLI che hai scritto tu) ed ego lite. Espone il browser come un set di strumenti JavaScript che girano dentro la pagina: snapshot, fill, click, wait, navigate, capture. L'agente scrive uno snippet JavaScript che richiama questi strumenti, e `ego-browser` lo esegue sulla pagina in un solo passaggio. |
| **Più lo usi, più il tuo agente diventa veloce: l'esperienza si accumula** *(in arrivo)* | La maggior parte del tempo che un agente dedica ai task nel browser se ne va in tentativi ed errori. La Skill ufficiale di ego lite condensa ogni azione riuscita in strumenti e flussi di lavoro riutilizzabili, così i task simili eseguiti in seguito sono fino a 5x più veloci. |

## ego lite rispetto ai prodotti esistenti

La maggior parte degli strumenti è in grado di automatizzare un browser. Le domande che contano davvero sono: che browser si ritrova l'agente, se nel frattempo puoi continuare a lavorare e se lo strumento è pensato per l'agente che usi già o per un agente integrato nel browser stesso.

| Funzionalità | ego lite | Estensioni del browser<br><sub>Claude/Codex in Chrome</sub> | Browser integrati<br><sub>Browser integrato di Claude/ChatGPT</sub> | Browser cloud<br><sub>Browserbase/Browser Use</sub> | CLI per browser<br><sub>playwright-cli/Browser Harness</sub> | Browser AI<br><sub>Comet/Dia</sub> |
|---|:---:|:---:|:---:|:---:|:---:|:---:|
| Funziona con qualsiasi agente AI | ✓ | — | — | ✓ | ✓ | — |
| Usa i tuoi accessi del browser | ✓ | ✓ | — | — | — | ✓ |
| Meno CAPTCHA | ✓ | ✓ | — | — | — | ✓ |
| Lavora su tutto il tuo computer | ✓ | — | ✓ | — | ✓ | — |
| Non dirotta il tuo browser | ✓ | — | ✓ | ✓ | — | — |
| Multitasking in parallelo | ✓ | — | — | ✓ | — | — |
| Gestisce scraping su larga scala | ✓ | — | — | ✓ | ✓ | — |
| Si usa come browser quotidiano | ✓ | ✓ | — | — | — | ✓ |
| Gratuito | ✓ | — | — | — | ✓ | — |
| Dati salvati in locale | ✓ | ✓ | ✓ | — | ✓ | — |
| Competenze riutilizzabili (in arrivo) | ✓ | — | — | — | — | — |

## Benchmark

Esecuzioni più veloci, tassi di successo più alti, meno token. Abbiamo messo alla prova ego-browser e altri quattro strumenti per il browser pensati per gli agenti AI su Real-World Bench: 31 task complessi di automazione del browser su siti web reali e online. ego-browser è in testa per velocità e tasso di successo, e costa meno: con ego-browser il tuo agente porta a termine i task web complessi dal 47% al 63% più velocemente rispetto agli altri strumenti.

<div align="center">

<img src="docs/assets/real-world-bench.jpg" alt="Real-World Bench, 31 tasks: ego-browser vs Browser Harness, playwright-cli, chrome-devtools-cli and agent-browser on turns, rubric average, perfect rate, trajectory efficiency, average duration and average cost" width="100%" />

</div>

Tutti gli strumenti hanno eseguito gli stessi 31 task, guidati dallo stesso agente (pi) con lo stesso modello (gpt-5.6-sol, livello di ragionamento max), e lo stesso giudice li ha valutati secondo una rubrica specifica per ogni task. Un task conta come pieno successo solo se soddisfa tutti i requisiti.

## Documentazione

Tutorial, il riferimento completo degli strumenti e le guide di integrazione sono su [lite.ego.app/document/](https://lite.ego.app/document/).

## Community

- [Discord](https://discord.gg/5eGZVvHbTq), per domande, aiuto sulla configurazione e condivisione di Skill
- [GitHub Discussions](https://github.com/citrolabs/ego-lite/discussions), per idee e discussioni più lunghe
- [X/Twitter](https://x.com/ego_lite), per aggiornamenti e release

## Star History

<a href="https://github.com/citrolabs/ego-lite/stargazers">
<!-- star-history:start -->
<!-- Generated daily by .github/workflows/star-history.yml and published to the
     'star-history' branch, because main's ruleset will not take a bot commit. -->
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/citrolabs/ego-lite/star-history/star-history-dark.svg">
  <img alt="Star history" src="https://raw.githubusercontent.com/citrolabs/ego-lite/star-history/star-history-light.svg">
</picture>
<!-- star-history:end -->
</a>

## Licenza

I contenuti di questo repository sono rilasciati sotto [licenza MIT](LICENSE). Il browser ego lite è un download separato e gratuito.
