# Devin Cloud no fork (fatia nuvem)

Serviço do servidor para controlar sessões Devin Cloud pela API oficial,
sob SRP: o agente cloud é executor, não autoridade. O prompt carrega o
contexto `.srp/` declarado do repositório e o resultado volta como
proposta que passa pelo preflight/portão SRP (`DevinCloudGate.ts`) e por
aprovação humana explícita antes de ser aceita. Nada aqui faz merge,
escreve no repositório ou sobe qualquer coisa.

## Arquivos

- `DevinCloudService.ts` — criar sessão, acompanhar status, listar,
  mandar mensagem, encerrar. A chave vem das configurações do próprio
  T3 (`devinCloud.apiKey`/`organizationId`), nunca embutida, nunca lida
  de arquivo de credenciais, nunca logada nem ecoada.
- `DevinCloudGate.ts` — portão SRP do resultado: preflight do motor
  (`@t3tools/srp-engine`) sobre diff ou caminhos alterados, bloqueio de
  segredo em texto claro no diff, e aceite só com `approved: true`
  (mesmo padrão de `SrpService.applyProposal`). Link de PR sem diff é
  alegação, não evidência: bloqueia até o diff ser buscado.
- `DevinWikiImport.ts` — importador DeepWiki via MCP do Devin
  (`https://mcp.devin.ai/mcp`, `read_wiki_structure` +
  `read_wiki_contents`, JSON ou SSE) e o worker de auto-update.
- `DevinCloudService.test.ts` / `DevinWikiImport.test.ts` — HTTP/MCP
  mockados, nenhuma chamada real.
- `demo.mjs` — demo local com HTTP mockado: `node apps/server/src/devin-cloud/demo.mjs`.

## Endpoints confirmados (docs.devin.ai, conferidos em 2026-12-30)

v3 é a API atual e o caminho primário (token de service user/PAT
`cog_`, escopo de organização):

| Operação     | Endpoint                                                                                                                                               |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Criar sessão | `POST /v3/organizations/{org_id}/sessions` (`prompt` obrigatório; `repos`, `tags`, `title`, `max_acu_limit`, `devin_mode`, `structured_output_schema`) |
| Status       | `GET /v3/organizations/{org_id}/sessions/{devin_id}`                                                                                                   |
| Listar       | `GET /v3/organizations/{org_id}/sessions` (`first`/`after`, resposta `{items, end_cursor}`)                                                            |
| Mensagem     | `POST /v3/organizations/{org_id}/sessions/{devin_id}/messages` (`{message}`; retoma sessão suspensa)                                                   |
| Encerrar     | `DELETE /v3/organizations/{org_id}/sessions/{devin_id}` (`?archive=true` arquiva junto; encerrada não retoma)                                          |

Resposta de sessão: `session_id`, `url`, `status`
(`new|claimed|running|exit|error|suspended|resuming`), `status_detail`,
`acus_consumed`, `pull_requests[]` (`pr_url`, `pr_state`),
`structured_output` (em get/list). Erros em RFC 9457
(`detail`/`title`/`error_code`). Permissões: criar exige
`UseDevinSessions`; mensagem/encerrar, `ManageOrgSessions` (ou ser o
criador da sessão).

Fontes: páginas "Create Session", "Send a message to a session",
"Terminate Session", "List Sessions" e o guia "Migrating from v1/v2"
em docs.devin.ai/api-reference (atualizadas em set–nov/2026).

## Escolha v3 × v1 e desconhecidos formais

Com `organizationId` configurado, o serviço usa v3. Sem ele, cai para
o fallback legado v1 (`POST /v1/sessions` com prompt ≤ 30.000
caracteres, `GET /v1/sessions`, `GET /v1/session/{session_id}`; chave
legada `apk_`/`apk_user_`), que segue funcionando durante a deprecação.

Desconhecidos registrados, sem chute:

- **Encerrar no v1**: o guia de migração lista `—` (não existe endpoint
  v1 de delete/terminate). `terminateSession` no v1 falha com
  `DevinCloudUnsupportedError` e não envia nada.
- **Mensagem no v1**: o endpoint `POST /v1/session/{session_id}/message`
  consta no guia, mas o corpo da requisição não foi confirmado na
  documentação pública conferida. `sendMessage` no v1 falha igual, em
  vez de inventar o corpo.
- **Formato da lista v1**: não confirmado; o código aceita array puro
  ou campo `items`/`sessions` e falha alto em qualquer outra forma.
- **Limite de prompt no v3**: não documentado nas páginas conferidas;
  o teto de 30.000 caracteres do v1 é mantido como guarda local
  declarada, não como afirmação sobre a API.

## Configuração no T3

A chave entra nas configurações do próprio T3, no mesmo padrão das
credenciais de provider: `DevinCloudSettings` em
`packages/contracts/src/settings.ts` declara `apiKey` como
`SettingsSecretValue` + `secretSetting` (campo de senha no formulário
de settings), `organizationId` como texto e `wikiAutoUpdate`
(`{enabled, intervalMinutes}`, padrão ligado a cada 60 min); o campo
vive em `ServerSettings.devinCloud` e o patch parcial
`ServerSettingsPatch.devinCloud` (também no
`ClientServerSettingsPatch`) aceita os três campos.
`apps/server/src/settingsSecrets.ts` mapeia o segredo
(`devin-cloud-apiKey`) para o armazenamento de segredos local do app,
fora do arquivo de settings, e os clientes só veem a versão redigida.
`layerFromSettings` resolve a chave a cada operação (edição nas
settings vale na hora); sem chave, toda operação falha como
não-configurada e nada é enviado. `layer(config)` explícito fica para
testes/demo. Nada de formulário externo, cofre de terceiros ou variável
de ambiente.

Para ligar na conta Devin Max do Marcus, falta criar o service user
(ou PAT) na organização Devin com as permissões acima, pegar o
`org_id` (Settings → Devin API na conta Devin) e colar chave e org_id
no campo de configuração do T3. Registrar custo (`acus_consumed`) no
placar de uso, como os demais providers, segue pendente.

## RPC e ligação no servidor

Contrato em `packages/contracts/src/devinCloud.ts`, métodos em
`WS_METHODS` (`packages/contracts/src/rpc.ts`), handlers em
`apps/server/src/ws.ts`, serviços ligados na composição em
`apps/server/src/server.ts` (`layerFromSettings` dos dois serviços +
worker de auto-update). Permissões: `listSessions`/`getSession`/
`gateProposal`/`wikiImportStatus` = leitura; `createSession`/
`sendMessage`/`terminateSession`/`acceptProposal`/`importWiki`/
`checkWikiUpdate` = operar (client guard espelha os de operar).
Listar sem chave retorna `{sessions: [], configured: false}`, não erro:
a UI mostra o estado de configuração. `gateProposal` busca a sessão e
julga evidência; `acceptProposal` recusa sem `approved: true` e recusa
veredito bloqueado mesmo com aprovação. Erros viram
`DevinCloudRequestError {message}`, sem vazar a chave.

## Importador DeepWiki dentro do protocolo

Separação de audiência (decisão do Marcus, 2026-12-30): agentes Devin
(nuvem e SSH) NÃO carregam a documentação importada no prompt — eles já
têm o harness e a wiki do Devin; recebem só o bloco de
contratos/governança do SRP. Agentes locais de outros providers recebem
a documentação importada no contexto. No `.srp/` ela permanece marcada
gerado/importado com proveniência: espelho para quem não tem Devin, a
fonte continua sendo a wiki.

Documentação gerada e padronizada entra direto, sem proposta segurada
nem aprovação arquivo a arquivo (aprovação humana continua para o
gerador SRP e para diffs cloud): `devinCloud.importWiki {cwd, repoName}`
escreve `.srp/knowledge/deepwiki-<repo>-<seção>.json`, uma página por
seção/tópico (headings H1/H2; sem headings, um arquivo), mais
`.srp/knowledge/deepwiki-index.json` listando páginas (slug, título,
id `urn:srp:<authority>:knowledge:<repo>/deepwiki-...`, arquivo, hash
SHA-256 do conteúdo, `x-refs`). Cada página declara proveniência
(`source: deepwiki:owner/repo`, `imported_at`, `tool`, confiança 0,5 —
importado, não verificado localmente) e `generated_by: deepwiki-import`,
distinto de conhecimento manual: reimportação substitui só arquivos
importados (marcador + proveniência), remove os que não vierem mais e
recusa sobrescrever arquivo manual com o mesmo nome. `x-refs` aponta
contratos declarados cujos paths aparecem no texto da página, detectado
deterministicamente. Conteúdo acima dos tetos (500 registros, 4M de
chars, 120k por registro com chunking por parágrafo) vira registro
`formal-unknown` de overflow listando o omitido: nunca descarte
silencioso. Extensões são campos `x-` declarados; a validação SRP não
quebra.

O motor acessa tudo: `readKnowledgeIndex` e `searchKnowledge` em
`packages/srp-engine` (busca por termo sobre conhecimento manual e
importado, título pesa mais, retorna página + trecho + refs), expostos
em `srp.searchKnowledge {cwd, query, limit?}` (leitura). O contexto
`<srp>` injetado (`buildAgentContext`) resume o índice importado com
orçamento (proveniência, até 8 páginas, como buscar/ler uma página),
sem despejar a wiki inteira.

## Auto-update da documentação importada

Polling, não webhook (nenhum webhook é presumido): o worker
`layerAutoUpdateWorker` verifica os imports registrados no intervalo
declarado em `devinCloud.wikiAutoUpdate` (mínimo 5 min), detecta
mudança por hash de página, reimporta só páginas adicionadas/mudadas
(+ índice), remove as que sumiram e registra o diff
(added/changed/removed). Sem mudança, nada no repositório é reescrito.
Falha de rede/chave mantém a última versão boa e registra `lastError`
no status; sem chave o worker não envia nada. O registro persistente
(cwd, repoName, hashes, última verificação/importação, último diff,
último erro) vive no armazenamento do servidor
(`<baseDir>/devin-wiki-imports.json`); os hashes também estão no
índice `.srp/knowledge/deepwiki-index.json`, que reconstrói o estado
se o registro sumir. Consultável em `devinCloud.wikiImportStatus {cwd}`
e verificação manual imediata em `devinCloud.checkWikiUpdate {cwd}`
(mesmo status + `changed`).

## Terceiro plano: Devin no host via SSH

`DevinSshHostService.ts` — o T3 no Mac gerencia agentes Devin de
desktop/host remoto pelo `ssh` do sistema, executando o Devin CLI do
próprio host (`devin -p`, harness Devin Local) com as credenciais do
host (`devin auth login` feito lá). O Remote-SSH proprietário do
Devin Desktop (REH no host) **não** é usado; harness/codewiki do host
ficam intactos e nenhuma credencial do host é lida, guardada ou
enviada. Autenticação só por chave/agente: `BatchMode=yes`,
`PasswordAuthentication=no`, `KbdInteractiveAuthentication=no`,
`PreferredAuthentications=publickey`; não existe campo de senha
(`identityFile` é só caminho de chave do sistema).

Hosts em `devinCloud.sshHosts[]` nas settings
(`{id,label,host,user?,port?,identityFile?,remoteCwd?,devinCommand?}`,
CRUD + testar conexão na seção Devin das Settings; salvar host exige
autoridade de provider, pois nomeia comando que o servidor roda).
Host/usuário/comando validados no contrato e de novo no serviço
(sem `-` inicial, sem sintaxe de shell); ssh via processo filho com
args array (`shell: false`, `--` antes do destino, comando remoto
montado só de tokens com quote), runner injetável/mockável.

RPC: `devinCloud.sshTestHost` (conexão + `devin --version` +
`devin auth status` se responder; falha de conexão volta
`{ok:false, detail}`, não erro), `sshStartSession` (instrução com
bloco `<srp>` do cwd local no stdin de `devin -p` no `remoteCwd`),
`sshGetSession` (status/saída), `sshTerminateSession` (mata o filho
ssh) e `sshGateProposal` (busca `git -C remoteCwd diff HEAD` —
fallback `diff` sem HEAD — mais `status --porcelain -z` para
untracked, julga no `DevinCloudGate`; `approved:true` registra o
aceite e veredito bloqueado recusa mesmo com aprovação). Permissões:
get = leitura; test/start/terminate/gate = operar.

Limites honestos: o cliente ACP do repo é acoplado a provider
instances/orquestração de threads, não um transporte genérico para
comando ssh arbitrário — por isso `devin -p` não-interativo com
prompt no stdin, sem mensagem no meio da sessão (uma instrução,
saída acompanhada, diff no portão). Sessões vivem na memória do
servidor (restart perde o registro; o processo no host não é
retomado). Pressupõe `devin -p` lendo a instrução do stdin e o
host já com chave aceita no `known_hosts` (host key desconhecida
falha fechado, sem auto-aceite). Testes com SSH mockado em
`DevinSshHostService.test.ts`; nenhuma conexão real foi feita.
