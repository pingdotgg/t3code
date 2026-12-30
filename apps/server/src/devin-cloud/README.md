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
- `DevinCloudService.test.ts` — HTTP mockado, nenhuma chamada real.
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

## Configuração no T3 e o que falta ligar

A chave entra nas configurações do próprio T3, no mesmo padrão das
credenciais de provider: `DevinCloudSettings` em
`packages/contracts/src/settings.ts` declara `apiKey` como
`SettingsSecretValue` + `secretSetting` (campo de senha no formulário
de settings) e `organizationId` como texto; o campo vive em
`ServerSettings.devinCloud`. `apps/server/src/settingsSecrets.ts` mapeia
o segredo (`devin-cloud-apiKey`) para o armazenamento de segredos local
do app, fora do arquivo de settings, e os clientes só veem a versão
redigida. `layerFromSettings` resolve a chave a cada operação (edição
nas settings vale na hora); sem chave, toda operação falha como
não-configurada e nada é enviado. `layer(config)` explícito fica para
testes/demo. Nada de formulário externo, cofre de terceiros ou variável
de ambiente.

Para ligar na conta Devin Max do Marcus, falta:

1. Criar o service user (ou PAT) na organização Devin com as permissões
   acima e pegar o `org_id` (Settings → Devin API na conta Devin).
   Ele cola chave e org_id no campo de configuração do T3.
2. Seção dedicada nas telas de Settings (web/desktop/mobile) renderizando
   o formulário `devinCloud`, e ligar `layerFromSettings` na composição
   de camadas do servidor com RPC/UI: sessões cloud como threads
   remotas, criar/mensagem/encerrar, e a busca do diff do PR pela camada
   de source-control existente para alimentar `gateDevinCloudProposal`
   antes do aceite humano.
3. Registrar custo (`acus_consumed`) no placar de uso, como os demais
   providers.

Esta fatia entrega campo de configuração + serviço + portão + testes +
demo, sem provider local/ACP (cancelado: o agente roda no ambiente do
Devin, com o harness dele intacto) e sem tocar na composição do
servidor.
