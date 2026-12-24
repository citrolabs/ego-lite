<div align="center">

<img src="docs/assets/banner.png" alt="ego lite" width="100%" />

**O navegador mais rápido para agentes de IA automatizarem a web**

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
  <b>Português</b> ·
  <a href="README.es.md">Español</a> ·
  <a href="README.fr.md">Français</a> ·
  <a href="README.it.md">Italiano</a> ·
  <a href="README.ru.md">Русский</a>
</p>

</div>

O ego (lite) é um navegador que permite que você e seus agentes de IA trabalhem em paralelo. Seus agentes executam várias tarefas no navegador, cada um no seu próprio Space (áreas de trabalho isoladas dentro do mesmo navegador), enquanto você navega livremente no seu próprio Space — e nenhum agente tira o navegador de você. E a automação em si termina mais rápido e com menos tokens.

Ferramentas existentes como browser-use e agent-browser são uma ponte para o navegador, não um navegador. Como nenhuma delas tem um navegador próprio, precisam pilotar um de fora. Aí os seus dados (logins, cookies, sessões) raramente chegam intactos do outro lado, a conexão é instável e, no fim, você e o agente disputam o controle da mesma janela. O ego lite é um único navegador, pensado desde o início para vocês dois compartilharem. Não precisa de configuração extra: pelo `ego-browser`, o agente sempre alcança os seus logins e as suas guias de verdade.

## Demo

https://github.com/user-attachments/assets/ffe7954b-58ee-411e-b35d-ec30c58a08bc

## Início rápido

Hoje o ego lite roda no macOS e no Windows, e o Linux está no [roadmap](https://lite.ego.app/roadmap).

### 1. Instalar

Escolha o que combina melhor com o seu fluxo.

**1.1 Baixe o app**

<a href="https://cdn.ego.app/setup/macos/arm64/egolite-Y7MbxKIuhzFB.dmg"><img src="https://img.shields.io/badge/⬇%20Apple%20Silicon-.dmg-000000?style=for-the-badge&logo=apple&logoColor=white" alt="Download ego lite for Apple Silicon" /></a>
<a href="https://cdn.ego.app/setup/macos/x64/egolite-Y7MbxKIuhzFB.dmg"><img src="https://img.shields.io/badge/⬇%20Intel-.dmg-000000?style=for-the-badge&logo=apple&logoColor=white" alt="Download ego lite for Intel" /></a>
<a href="https://cdn.ego.app/setup/windows/x64/egoliteSetup-Y7MbxKIuhzFB.exe"><img src="https://img.shields.io/badge/⬇%20Windows-.exe-000000?style=for-the-badge&logo=data:image/svg%2Bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI%2BPHBhdGggZmlsbD0iI2ZmZiIgZD0iTTAgMGgxMS4zNzd2MTEuMzcySDB6bTEyLjYyMyAwSDI0djExLjM3MkgxMi42MjN6TTAgMTIuNjIzaDExLjM3N1YyNEgwem0xMi42MjMgMEgyNFYyNEgxMi42MjN6Ii8%2BPC9zdmc%2B" alt="Download ego lite for Windows" /></a>

Clique para baixar e depois abra o arquivo para instalar. Nos dois casos, o ego lite adiciona a Skill `ego-browser` à pasta de Skills de todos os agentes na sua máquina.

**1.2 Adicione a Skill com npx**

Instale apenas a Skill `ego-browser`:

```bash
npx skills add citrolabs/ego-lite
```

A Skill usa a ferramenta `js_repl` do ego-browser MCP quando ela está disponível. Caso contrário, para novas tarefas locais, usa a CLI e ajuda você a instalar o ego lite se necessário. Se a sandbox bloquear a CLI, o agente pode configurar o MCP na mesma conversa e retomar a tarefa. Talvez seja preciso recarregar o cliente.

**1.3 Deixe o seu agente configurar tudo**

Cole isto no seu agente:

```
Configure o ego lite para mim: https://github.com/citrolabs/ego-lite

Leia `skills/ego-browser/references/install.md` e siga os passos para instalar o ego lite.
```

Na primeira inicialização, o ego lite faz uma única pergunta: se você quer migrar os seus dados do Chrome. Diga sim e o seu agente herda os logins, cookies, extensões e favoritos que você já tem.

### 2. Faça a sua primeira tarefa

No CLI do seu agente, digite `/ego-browser` seguido de um espaço e descreva o que você quer em linguagem natural:

```
ego-browser siga @ego_lite no x.com para mim
```

O agente carrega a Skill `ego-browser`, abre a página no Space dele, lê um Snapshot (a página convertida em texto estruturado), executa ações na página e depois volta com o resultado — tudo isso enquanto as suas guias permanecem intocadas.

Seu histórico, seus cookies e tudo mais que o navegador guarda ficam no seu dispositivo. O ego lite coleta bem pouco: apenas sinais simples de produto, por exemplo, se você definiu ou não o ego lite como navegador padrão.

## Destaques do ego lite

| Recurso | O que faz |
|---|---|
| **Baseado em código, não em CLI: mais rápido e com menos tokens em tarefas complexas** | Os recursos que o ego lite expõe ao agente são empacotados como funções JavaScript que o agente chama diretamente. Assim, ele faz o que faz de melhor: escrever código, compondo uma tarefa de várias etapas em uma única resposta do modelo, em vez de ficar preso no ciclo de “chamar dois comandos, ver o resultado, chamar mais dois comandos”. Em comparação com a abordagem convencional de CLI, fluxos complexos terminam bem mais rápido, com taxa de sucesso mais alta e muito menos chamadas de ferramenta por tarefa — e o custo por tarefa cai bastante. |
| **Um Space dedicado para cada agente** | O ego lite dá a cada agente o seu próprio Space, totalmente isolado. Você navega em primeiro plano, o agente trabalha em segundo plano e um não atrapalha o outro. Você consegue ver a qualquer momento qual Space tem um agente rodando, e pode assumir o controle ou interromper a tarefa quando quiser. |
| **Multitarefa dos agentes em Spaces, workspaces paralelos dentro do mesmo navegador** | Cada Space fica com o seu próprio agente de IA ou a sua própria tarefa, todos rodando ao mesmo tempo. Claude Code enriquecendo 10 leads em 10 Spaces paralelos. Codex extraindo dados de 5 sites de concorrentes em outros 5 Spaces. Eles não entram em conflito nem roubam as suas guias. Seu mouse continua onde você deixou. |
| **O Snapshot de página mais poderoso do mercado** | Graças a customizações no núcleo do navegador, o ego lite gera os Snapshots de página de maior qualidade — a leitura da página em texto, que é o que os modelos usam para “ver” e agir numa página web. Ele lida com casos difíceis, como iframes aninhados em vários níveis, exatamente onde outras abordagens costumam quebrar. |
| **Qualquer agente consegue controlá-lo pelo `ego-browser`** | O `ego-browser` é a camada de conexão entre qualquer CLI de agente (Claude Code, Codex, Cursor ou um CLI próprio) e o ego lite. Ele expõe o navegador como um conjunto de ferramentas JavaScript que rodam na própria página: snapshot, fill, click, wait, navigate, capture. O agente escreve um trecho de JavaScript que chama essas ferramentas, e o `ego-browser` executa tudo na página de uma vez só. |
| **O agente acumula experiência e fica mais rápido a cada uso** *(em breve)* | A maior parte do tempo de um agente em tarefas no navegador se perde em tentativa e erro. A Skill oficial do ego lite transforma cada ação bem-sucedida em ferramentas e fluxos reutilizáveis, então tarefas parecidas daí em diante rodam até 5x mais rápido. |

## ego lite vs produtos existentes

A maioria das ferramentas consegue automatizar um navegador. O que importa de verdade é qual navegador o agente recebe, se você consegue continuar trabalhando ao mesmo tempo e se a ferramenta foi feita para o agente que você já usa ou para um agente embutido.

| Recurso | ego lite | Extensões de navegador<br><sub>Claude/Codex in Chrome</sub> | Navegadores integrados<br><sub>Navegador integrado do Claude/ChatGPT</sub> | Navegadores em nuvem<br><sub>Browserbase/Browser Use</sub> | CLIs de navegador<br><sub>playwright-cli/Browser Harness</sub> | Navegadores com IA<br><sub>Comet/Dia</sub> |
|---|:---:|:---:|:---:|:---:|:---:|:---:|
| Funciona com qualquer agente de IA | ✓ | — | — | ✓ | ✓ | — |
| Usa seus logins do navegador | ✓ | ✓ | — | — | — | ✓ |
| Menos CAPTCHAs | ✓ | ✓ | — | — | — | ✓ |
| Trabalha em todo o seu computador | ✓ | — | ✓ | — | ✓ | — |
| Não sequestra seu navegador | ✓ | — | ✓ | ✓ | — | — |
| Multitarefa em paralelo | ✓ | — | — | ✓ | — | — |
| Executa scraping em grande escala | ✓ | — | — | ✓ | ✓ | — |
| Serve como navegador do dia a dia | ✓ | ✓ | — | — | — | ✓ |
| Grátis | ✓ | — | — | — | ✓ | — |
| Dados armazenados localmente | ✓ | ✓ | ✓ | — | ✓ | — |
| Habilidades reutilizáveis (em breve) | ✓ | — | — | — | — | — |

## Benchmarks

Execuções mais rápidas, taxas de sucesso mais altas, menos tokens. Testamos o ego-browser e outras quatro ferramentas de navegador para agentes de IA no Real-World Bench: 31 tarefas complexas de automação de navegador em sites reais, no ar. O ego-browser lidera em velocidade, taxa de sucesso e custo, e faz seu agente concluir tarefas web complexas de 47% a 63% mais rápido do que as outras ferramentas.

<div align="center">

<img src="docs/assets/real-world-bench.jpg" alt="Real-World Bench, 31 tasks: ego-browser vs Browser Harness, playwright-cli, chrome-devtools-cli and agent-browser on turns, rubric average, perfect rate, trajectory efficiency, average duration and average cost" width="100%" />

</div>

Todas as ferramentas rodaram as mesmas 31 tarefas, com o mesmo agente (pi) e o mesmo modelo (gpt-5.6-sol, esforço de raciocínio max), e o mesmo juiz avaliou cada tarefa por uma rubrica própria. Uma tarefa só conta como sucesso completo quando todos os requisitos são atendidos.

## Documentação

Os tutoriais, a referência completa das ferramentas e os guias de integração estão em [lite.ego.app/document/](https://lite.ego.app/document/).

## Comunidade

- [Discord](https://discord.gg/5eGZVvHbTq) — dúvidas, ajuda com a configuração e troca de Skills
- [GitHub Discussions](https://github.com/citrolabs/ego-lite/discussions) — ideias e discussões mais longas
- [X/Twitter](https://x.com/ego_lite) — novidades e lançamentos

## Histórico de estrelas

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

## Licença

O conteúdo deste repositório é disponibilizado sob a [Licença MIT](LICENSE). O navegador ego lite é um download separado e gratuito.
