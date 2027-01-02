# Regras para quem trabalha neste projeto (pessoas e agentes de código)

Mais de um agente trabalha aqui ao mesmo tempo. Estas regras existem porque uma cópia antiga já foi gravada por cima do `main` duas vezes, em 27/12 e em 29/12/2026, e nas duas o servidor parou de iniciar.

## Antes de começar

1. Comece por uma branch nova, criada do `main` atual. Não grave direto no `main`: tudo entra por pull request, com os testes do GitHub passando.
2. Rode `git pull` antes de editar e de novo antes de enviar.
3. Envie só os arquivos que você mudou, em commits pequenos. Nunca exporte o projeto inteiro por cima da branch e nunca use `git push --force`.
4. Em conflito, junte as duas versões. Não escolha a sua inteira.
5. Rode `npm run typecheck`. Se aparecerem dezenas de erros, ou se `server/notaasPlatformContract.ts` voltar a existir, a sua cópia é antiga: descarte-a e baixe o projeto de novo do GitHub.

## O que não pode voltar

- Notaas e NNotas. A nota fiscal vai direto à SEFAZ e ao sistema nacional de NFS-e (`server/sefaz/`, `server/nfse.ts`).
- E-mail fixo de administrador geral. O acesso vem da permissão da conta (`scripts/set-super-admin.ts`).
- Produtos, clientes ou receitas de exemplo em loja nova.
- Chave, senha ou certificado no código.

## Em andamento

Escreva aqui o que está fazendo antes de começar e apague a linha ao terminar. Assim dois agentes não corrigem o mesmo ponto.

## O que falta no código

Só o que depende de fora. O resto está pronto e testado: não refaça.

- Campos de preço final da NT 2026.012 (`vUnComFinal`, `vProdFinal`), até 05/04/2027. Espere o esquema oficial.
- NFS-e das lojas do Simples a partir de 01/03/2027. Espere o leiaute nacional com IBS e CBS.
- As dúvidas da aba "Dúvidas a responder" de `docs/entrega-contratacao-e-impostos.xlsx`. Não escolha no lugar do dono, do contador ou do advogado.

## Decisões já tomadas

- A partir de 01/03/2027 o IBS e a CBS entram na base do ICMS por padrão. A loja só exclui assinando a escolha na tabela de impostos, e a devolução repete a nota original.

- Contingência SVC-AN: o endereço certo é `sefazvirtual.fazenda.gov.br`, o que a biblioteca já usa. O governo desligou `svc.fazenda.gov.br` em 11/02/2025: não troque de volta.
- Nota do Simples a partir de 01/03/2027: leva IBS e CBS (`gIBSSN` e `gCBSSN`). O DAS já reparte IBS em 2027 e 2028 (LC 214/2025, Anexo XVIII).
- Curva ABC: só no plano Pro (`advanced_reports`), no estoque e na tela de várias lojas. A sugestão de compra é de todos os planos.
- Cobrança do plano: o mensal é pago pelo cliente no Checkout Pro, e o anual é cobrança automática a cada 12 meses (`paymentMethodFor`, em `src/lib/contracting.ts`). O servidor decide pelo período e ignora a forma que a tela mandar. Cobrança autorizada não libera o plano: só a primeira aprovada.
- Vencimento do plano: o mensal avisa a partir de 10 dias antes e tem 5 dias úteis de tolerância; o anual avisa a 30, 15, 10 e 5 dias e no dia, e tem 15 dias úteis. Depois, bloqueia (`src/lib/planNotice.ts`, `lastGraceDay` em `src/lib/entitlements.ts`). Anual encerrado a pedido da loja: 5 dias corridos. Teste grátis: sem tolerância.
- Módulo fiscal avulso: R$ 89,90 por mês (`src/lib/plans.ts`).
- Emissão e recebimento de notas são manuais por padrão. O modo automático exige a ciência gravada do proprietário.
- O lojista confirma a tabela de impostos uma vez; os itens seguem a tabela (`src/lib/itemTaxes.ts`, `server/taxSetup.ts`).
- PIS e COFINS monofásicos: só medicamento, conforme o NCM. Ração, vacina veterinária e higiene de animal não são (`src/lib/itemTaxes.ts`, fontes em `docs/fiscal-fontes.md`). Item de higiene de uso humano é a loja que marca.
- O contrato aceito no site está em `server/contractTermText.ts`. Se mudar o que o sistema faz, confira se o texto continua verdadeiro.
- O sistema publicado não abre dentro de outro site (`frameguard` em `server/securityHeaders.ts`). A prévia com `npm run dev` continua abrindo: não desligue por causa dela.
- A entrada, o link da loja e a contratação ficam prontos em menos de 2 s no celular. Por isso `src/Entrance.tsx` não traz o banco, o login do Google nem o painel (`src/App.tsx`): quem importar um deles ali derruba o teste LOJ-05.
- Preço, estoque, limite do plano e permissão são conferidos no servidor e em `firestore.rules`, não só na tela.

- Cargos: a divisão está em `src/lib/permissions.ts`, lida pelo servidor e pelas telas e repetida em `firestore.rules`. Mudou um, mude os dois e rode `npm run test:rules`. O gerente só cuida de caixa e estoque na equipe e não ajusta saldo nem custo à mão; o caixa só dá baixa no fiado (`src/components/OpenCreditPanel.tsx`) e dá até 5% de desconto (`maxDiscountPercent`). O limite vale também para a venda feita sem internet: acima dele, ela fica guardada no aparelho até o gerente entrar e enviar.
- Nome, CPF e CNPJ aparecem inteiros na tela e na impressão. Telefone, e-mail e endereço passam por `usePrivacy()` (`src/components/Privacy.tsx`), também em tela nova. Documento de pessoa ou empresa de verdade não entra no código nem em teste: o teste DOC-04 confere.
- O administrador geral pode exigir o código do aplicativo autenticador. O servidor e `firestore.rules` conferem, e só quem entrou com o código liga a exigência. O próprio perfil (`users/{uid}`) não pede o código: sem isso, ninguém conseguiria entrar para ligá-lo.
- Pedido do site sem pagamento é cancelado após 2 dias, e o estoque volta (`server/orderExpiry.ts`). O boleto espera mais 3 dias pelo banco. Pagamento na entrega não entra na regra. Antes de cancelar, o servidor consulta a agência.
- Mudança feita pelo administrador geral grava `platformAuditLogs`: na tela, no mesmo lote (`src/lib/platformAudit.ts`); no servidor, logo depois (`server/platformAudit.ts`).
- A cópia de segurança semanal fica por 4 semanas, não por 14: o contrato promete apagar os dados em até 60 dias.
- Fechamento do caixa: o valor contado começa vazio. Com venda deste aparelho sem enviar, a tela tenta enviar e, se sobrar alguma, só fecha com a confirmação de quem está no caixa, que fica anotada no fechamento (`src/lib/registerClosing.ts`).

## Código

- O servidor roda TypeScript direto no Node (`node server.ts`): só use tipos que podem ser apagados (sem `enum`, `namespace` ou propriedade no construtor) e escreva `.ts` nos imports.
- Textos da tela em português simples.
- Todo erro corrigido ganha um teste em `tests/integration/` ou `src/lib/__tests__/`.

## Antes de enviar

```bash
npm run lint
npm run test:unit
npm run test:integration
npm run build
npm run test:rules   # se mudou firestore.rules; precisa de Java
```

Não pule nem apague teste para passar.

## Onde ler mais

- Contratação e pagamento: `docs/contratacao.md`
- Segurança e cópias: `docs/seguranca.md`
- Leis e fontes fiscais: `docs/fiscal-fontes.md`
- Teste na SEFAZ antes de produção: `docs/fiscal-homologacao.md`
