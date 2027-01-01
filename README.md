# CampoPet — Gestão Multi-Loja para Agropecuárias e Pet Shops

Sistema SaaS web/PWA offline-first para gestão de varejo agropecuário, lojas de ração e pet shops (React 19, Vite, Express API, Firebase Auth & Firestore, Mercado Pago e emissão fiscal direta na SEFAZ).

## Arquitetura

- **Frontend (`src/`)**: React 19, Vite 8, Tailwind CSS 4, PWA (`vite-plugin-pwa`, `devOptions.enabled = false`).
- **Backend (`server.ts` / `server/`)**: API Express montada com Vite middleware em desenvolvimento (`npm run dev`). Responsável por:
  - Pedidos transacionais com cálculo de preço/estoque no servidor (`POST /api/orders`).
  - Integração **Mercado Pago** (assinaturas SaaS e checkout por loja via Pix/Checkout Pro; segredos exclusivamente no servidor).
  - Contratação pelo site: escolha do plano, termos de uso e anexo de dados com aceite gravado, pagamento no Mercado Pago (mensal no Checkout Pro, anual com cobrança automática) e loja criada depois do pagamento. Como abrir em [`docs/contratacao.md`](docs/contratacao.md).
  - Emissão fiscal direta: NF-e (55) e NFC-e (65) na SEFAZ do estado e NFS-e no sistema nacional, com o certificado A1 de cada loja. Manual ou automática com a ciência do proprietário. As NF-e contra o CNPJ da loja são captadas de hora em hora, com ciência manual ou automática e notificação no aparelho. O proprietário confirma a tabela de impostos uma vez, e cada produto recebe os impostos sozinho, na venda e na nota de compra. Um passo a passo no Hub Fiscal mostra o que falta para emitir. Fontes e licenças em [`docs/fiscal-fontes.md`](docs/fiscal-fontes.md); teste antes de produção em [`docs/fiscal-homologacao.md`](docs/fiscal-homologacao.md).
  - Equipe da loja: convites, perfis e o limite de pessoas do plano são conferidos no servidor.
  - Verificação de webhooks com HMAC-SHA256.
- **Banco e Regras (`firestore.rules`, `firebase-blueprint.json`)**: Firestore multi-tenant com isolamento por `storeId` e `organizationId`, além de segregação de acesso do `super_admin`.
- **Cloud Functions (`functions/`)**: Esqueleto pronto para migração de jobs/callables no plano Blaze do Firebase.

## Comandos

```bash
npm run dev          # Inicia servidor dev (Express + Vite) na porta 3000
npm run typecheck    # Checagem TypeScript (strict: true)
npm run lint         # ESLint nas regras do Firestore + tsc --noEmit
npm run lint:rules   # ESLint @firebase/eslint-plugin-security-rules
npm run test         # Executa todos os testes unitários (tsx --test)
npm run test:integration # Testa a API com banco, SEFAZ e Mercado Pago simulados
npm run test:rules   # Testa firestore.rules no Firebase Emulator (requer Java 25 + firebase-tools)
npm run build        # Build de produção em dist/
npm start            # Servidor de produção (rode o build antes)
npm run deploy:rules # Publica firestore.rules
npm run audit:producao # Confere os dados antigos, sem alterar nada
npm run seguranca:conferir    # Diz quais proteções do Google estão ligadas, sem alterar nada
npm run seguranca:ligar       # Liga as cópias de segurança e o código no login
npm run seguranca:bibliotecas # Procura falhas conhecidas nas bibliotecas
npm run seguranca:segredos    # Procura chave ou senha nos arquivos
npm run fiscal:conexao # Mostra quais órgãos fiscais este servidor alcança
```

## Variáveis de Ambiente

Copie `.env.example` e configure apenas no servidor (nunca use prefixo `VITE_` para segredos):

- `NODE_ENV=production`: `npm start` já liga. Se a hospedagem iniciar o servidor por outro comando, configure: sem ela o servidor sobe em modo de desenvolvimento e não reenvia sozinho as notas pendentes nem busca as de compra.
- `APP_URL`: Origem pública da aplicação, com `https://`. É para onde o Mercado Pago devolve quem pagou o plano, e identifica o remetente das notificações.
- `MERCADOPAGO_SAAS_ACCESS_TOKEN`, `MERCADOPAGO_WEBHOOK_SECRET`, `MERCADOPAGO_BASE_URL`, `MERCADOPAGO_TIMEOUT_MS`: Credenciais Mercado Pago SaaS. O endereço dos avisos e os eventos estão em [`docs/contratacao.md`](docs/contratacao.md).
- `BILLING_SANDBOX_ENABLED`: simula a cobrança da assinatura sem Mercado Pago (somente desenvolvimento).
- `BILLING_ENFORCE_ALL_PLANS`: com `true`, planos antigos e de cortesia também vencem. Sem ela, só vence quem já teve um pagamento confirmado por esta versão. A tolerância é de 5 dias úteis no mensal e de 15 no anual.
- `FISCAL_TICK_SECRET`: protege `POST /api/internal/fiscal/tick`. Enquanto está no ar, o servidor reenvia as notas pendentes a cada minuto, busca as de compra a cada hora, confere os pagamentos do plano a cada 10 minutos, cancela a cada hora os pedidos do site sem pagamento há 2 dias, repete as devoluções que falharam e apaga os registros de acesso com mais de 6 meses. Se a hospedagem o desliga quando ninguém usa (Cloud Run com mínimo zero), configure um agendador externo (Cloud Scheduler, cron) para chamar esse endereço a cada poucos minutos: ele faz tudo isso, não só a parte fiscal.
- `PAYMENT_WEBHOOK_BASE_URL`: endereço público que os bancos das lojas chamam quando um Pix é pago. Sem ela, vale o `APP_URL`; sem os dois, o endereço por onde a loja acessou o sistema.
- `CAMPOPET_CONTACT_EMAIL`: e-mail que recebe os contatos da página de planos. Só o administrador geral vê, no painel. Sem ela, os contatos ficam só na lista do painel.
- `CONTACT_EMAIL_WEBHOOK_URL`: opcional; serviço que envia esses contatos por e-mail. Só aceita endereço `https://`, porque leva nome e telefone. Sem ela, os contatos ficam só no painel do administrador geral.
- `FISCAL_HTTP_TIMEOUT_MS`: espera máxima por uma resposta da SEFAZ (padrão 30000).
- `FISCAL_TECH_CNPJ`, `FISCAL_TECH_NAME`, `FISCAL_TECH_EMAIL`, `FISCAL_TECH_PHONE`: opcionais; empresa responsável pelo sistema, impressa na nota (alguns estados exigem). Só entram com os quatro preenchidos.
- `FISCAL_TECH_CSRT_<UF>`: código de segurança do responsável técnico (CSRT) naquele estado, no formato `01:CODIGO`. A empresa do sistema pede na página da SEFAZ do estado. O Paraná já exige; nos demais, preencha quando passarem a exigir.
- `APP_ENCRYPTION_KEY`: Chave do cofre de credenciais fiscais e de pagamento (obrigatória em produção).
- `APP_ENCRYPTION_KEY_PREVIOUS`: só durante a troca da chave do cofre; a chave antiga. Passo a passo em [`docs/seguranca.md`](docs/seguranca.md).
- `TRUSTED_PROXY_HOPS`: quantos intermediários ficam na frente do servidor (padrão 1). Com Cloudflare ou outro WAF, use 2.
- `CSP_ENFORCE`: com `true`, o navegador passa a bloquear o que estiver fora da lista de origens. Sem ela, só avisa nos registros.
- `API_RATE_LIMIT_MULTIPLIER`: multiplica os limites de pedidos por minuto (padrão 1). Serve ao teste de carga, que sai todo de um endereço só.

## Política de Retenção e LGPD

- **Dados de clientes, tutores e pets**: Anonimização de campos identificáveis mediante solicitação do titular, preservando integridade financeira/estatística sem PII.
- **Dispensação controlada (`controlledDispensing`)**: Retenção obrigatória conforme **Portaria SDA/MAPA nº 837/2025** (base legal: cumprimento de obrigação legal/regulatória — art. 7º, II da LGPD). Os registros são append-only nas regras do Firestore.
- **Logs e auditoria (`auditLogs`)**: Imutáveis (`update`/`delete` negados); logs de servidor mascaram e-mail, telefone, CPF/CNPJ, UID e tokens.

## Checklist Manual de Produção (Firebase Console / GCP)

1. **Custom claim de `super_admin`**:
   - Configure `GOOGLE_APPLICATION_CREDENTIALS` localmente (nunca commite o JSON) e rode:
     ```bash
     npx tsx scripts/set-super-admin.ts <UID_DO_ADMIN>
     ```
   - Saia e entre de novo com essa conta. `npm run audit:producao` informa quantas contas já têm a permissão.
   - Nenhum e-mail tem acesso fixo no código. Entra como administrador geral quem tem essa permissão ou o cadastro ativo em `users` com o perfil `super_admin`.
2. **Firebase App Check**: Ative **reCAPTCHA Enterprise** no Firebase Console (App Check) e restrinja a API Key web por *HTTP referrer* no Google Cloud Console.
3. **Plano Blaze & Secret Manager** (se migrar de Express para Cloud Functions):
   - Migre segredos para o Google Secret Manager e publique `functions/` com `firebase deploy --only functions`.
4. **Regras e Emulator**:
   - Revise `firestore.rules`, rode `npm run test:rules` e publique com `npm run deploy:rules` junto com a versão do sistema: as regras antigas recusam os campos novos de cobrança, pedido e lote.
5. **Dependências (`package.json` / `bun.lock`)**:
   - Este repositório usa `bun.lock`. Para migrar para `npm` puro ou atualizar `esbuild`/`vite`/Vitest, valide em uma branch separada para não quebrar o ambiente de build.
6. **Conferência dos dados antigos**:
   - `GOOGLE_APPLICATION_CREDENTIALS=/caminho/service-account.json npm run audit:producao` procura cadastros que apontam para outra empresa, notas duplicadas, notas do regime regular emitidas como Simples, itens com NCM de ração sem confirmação, planos ativos sem fatura paga, pedidos com itens cortados e lotes com validade inventada. Só lê os dados e gera `auditoria-producao.csv`.
7. **Pix dinâmico da Efí**:
   - Na Efí, crie a aplicação com os escopos `cob.write`, `cob.read`, `webhook.write` e `webhook.read`, gere o certificado de produção e converta: `openssl pkcs12 -in certificado.p12 -out certificado.pem -nodes -password pass:`.
   - Em Configurações > Pagamentos, cole o mesmo `.pem` nos campos de certificado e de chave privada, salve em produção, teste a conexão e ative o aviso automático.
8. **Segurança**:
   - Siga os passos de [`docs/seguranca.md`](docs/seguranca.md): regras, cópias de segurança, código no login do administrador geral, bloqueio pelos cabeçalhos e WAF na borda.
