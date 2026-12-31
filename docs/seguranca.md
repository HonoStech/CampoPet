# Segurança do CampoPet

As 11 medidas da auditoria, o que cada uma faz no sistema e o que só o dono da conta Google consegue ligar.

## Resumo

| Medida | No código | Falta ligar fora do código |
| --- | --- | --- |
| 1. RLS (cada um só vê o que é seu) | Pronto | Publicar as regras (passo 1) |
| 2. Rate limit (limite de pedidos) | Pronto | Nada |
| 3. MFA (código no celular) | Pronto | Liberar no Google e tornar obrigatório (passos 2 a 4) |
| 4. Gestão de segredos | Pronto | Nada |
| 5. Validação do que chega | Pronto | Nada |
| 6. Consultas parametrizadas | Pronto | Nada |
| 7. Cabeçalhos de segurança | Pronto, com a lista completa só em modo de aviso | Passar a bloquear (passo 5) |
| 8. Busca de falhas nas bibliotecas | Pronto | Nada |
| 9. Registro de ações | Pronto | Publicar as regras (passo 1) |
| 10. WAF (filtro de ataques) | Filtro dentro do servidor | Filtro na borda da internet (passo 6) |
| 11. Cópias de segurança | Comando pronto | Ligar no Google (passos 2 e 3) |

## O que o dono precisa fazer, nesta ordem

1. **Publicar as regras junto com esta versão**: `npm run deploy:rules`. Sem as regras novas, o banco recusa o registro das
   ações, e o administrador geral não consegue salvar loja, convite nem acesso no painel.
2. **Entrar no Google pelo terminal** com a conta dona do projeto, no plano Blaze:

   ```bash
   gcloud auth application-default login
   npm run seguranca:conferir
   ```

   O comando só lê. Ele diz o que está ligado e quais administradores gerais ainda não têm o código.
   O código no login também pede a versão "Firebase Authentication with Identity Platform" (Console do Firebase >
   Authentication > Configurações).
3. **Ligar as cópias e o código**: `npm run seguranca:ligar`. Liga só o que falta, e repetir não muda nada:
   - cópia todo dia, guardada por 7 dias, e todo domingo, guardada por 4 semanas;
   - volta no tempo: o banco como estava em qualquer minuto dos últimos 7 dias;
   - trava contra a exclusão do banco inteiro;
   - código do aplicativo autenticador no login.

   O Google cobra as cópias e a volta no tempo conforme o tamanho do banco.
4. **Tornar o código obrigatório para administradores gerais.** No painel, aba Segurança: ligue o código na sua conta, saia,
   entre de novo com ele e toque em "Tornar obrigatório". O sistema só deixa quem entrou com o código fazer isso, para ninguém
   se trancar do lado de fora.
5. **Passar os cabeçalhos a bloquear.** Use o sistema publicado por alguns dias: entrar, vender, emitir nota, loja virtual e
   contratação. Procure `security.csp_violation` nos registros do servidor. Se nada legítimo aparecer, configure
   `CSP_ENFORCE=true`.
6. **Pôr um WAF na borda.** O filtro do servidor recusa o ataque, mas o pedido já chegou até ele. Para barrar antes, e para
   aguentar uma enxurrada de acessos, use Cloudflare ou Google Cloud Armor com domínio próprio. Depois:
   - configure `TRUSTED_PROXY_HOPS=2`. Sem isso, todos os clientes parecem vir do mesmo endereço e dividem um só limite;
   - feche o acesso direto ao endereço original da hospedagem. Por ele, o filtro da borda não vale e o endereço de
     internet do visitante pode ser falsificado.

## Antes de ligar as cópias: uma pergunta para o advogado

O contrato não fala das cópias de segurança. Um dado apagado some do sistema na hora, mas continua na cópia até ela vencer: até
4 semanas. Por isso a cópia semanal não fica pelas 14 semanas que o Google permite: o anexo do contrato promete terminar a
exclusão em até 60 dias (cláusula 11.2). O certificado A1 removido pela loja também continua na cópia, com criptografia.
Confirme com o advogado se o anexo deve dizer isso.

## O que cada medida faz

### 1. RLS

O Firestore não usa SQL, e o equivalente são as regras de `firestore.rules`: negam tudo o que não estiver liberado e conferem
loja, função e formato em cada leitura e gravação. `npm run test:rules` testa ataques entre lojas. A lista de ataques está em
`security_spec.md`.

**Cargos da loja.** A separação está em `src/lib/permissions.ts`. O servidor e as telas leem dali, e `firestore.rules` repete a
mesma divisão.

| Tarefa | Dono | Gerente | Caixa | Estoque |
| --- | --- | --- | --- | --- |
| Vender, abrir e fechar o caixa, pedidos do site e nota da venda | Sim | Sim | Sim | Não |
| Consultar estoque e validades | Sim | Sim | Sim | Sim |
| Receber nota de compra | Sim | Sim | Não | Sim |
| Dar baixa no fiado | Sim | Sim | Sim | Não |
| Ver e lançar no financeiro, cadastro de clientes e limite do fiado | Sim | Sim | Não | Não |
| Cadastrar produto e mudar preço | Sim | Sim | Não | Não |
| Cancelar, corrigir e devolver nota; nota avulsa e de serviço | Sim | Sim | Não | Não |
| Registrar venda com receita | Sim | Sim | Não | Não |
| Equipe | Todos | Só caixa e estoque | Não | Não |
| Ajustar saldo e lote à mão | Sim | Não | Não | Não |
| Plano, dados da loja, pagamentos, impostos da loja, outras lojas e registro de ações | Sim | Não | Não | Não |

**Dados pessoais na tela.** Nome, CPF e CNPJ aparecem inteiros nas telas e nas impressões, para quem tem acesso à tela. Telefone, e-mail e
endereço aparecem cobertos (`src/lib/masking.ts`). Dono, gerente e administrador geral têm o botão "Mostrar dados", que cobre de novo
sozinho em 5 minutos. O caixa e o estoquista não têm o botão. As chaves de pagamento nunca voltam ao navegador. Ficam sem máscara: a nota,
a ficha do cliente aberta para editar e a planilha do livro de receitas.

**Dados pessoais no código.** Nenhum documento de pessoa ou empresa de verdade fica escrito no código. O teste DOC-04 procura CPF e CNPJ
válidos no projeto inteiro e só aceita os números inventados da lista dele. Nos registros do servidor, CPF e CNPJ saem cobertos
(`server/logger.ts`).

A máscara cobre a tela, não o dado. Para vender e emitir a nota, o navegador do caixa ainda recebe do banco os clientes e os pedidos da
loja dele. Quem sabe usar as ferramentas do navegador consegue ver. O que o cargo não alcança, o banco não entrega.

### 2. Rate limit

`server/requestGuard.ts` conta os pedidos por minuto e por endereço de internet: 600 no geral, 240 nas páginas públicas, 120 no
painel do administrador geral e 1.200 nos avisos de pagamento. Quem passa recebe a resposta 429 com o tempo de espera. Rotas
sensíveis têm um segundo limite, por conta. A contagem é de cada servidor: com dois no ar, o limite dobra.

### 3. MFA

Qualquer pessoa da equipe liga o código em Configurações > Segurança, e o administrador geral, na aba Segurança do painel. Quando
é obrigatório, o servidor e as regras do banco recusam o administrador geral que entrou sem ele.

**Perdeu o celular?** Com a chave guardada na hora de ligar, cadastre o código em outro aparelho. Sem ela, o dono do projeto
abre o Console do Firebase > Authentication, escolhe a pessoa e remove o segundo fator. Confirme antes, por telefone, que é ela
mesma.

**Tirar o acesso de um administrador geral:** rode `npx tsx scripts/set-super-admin.ts <UID> --revoke`. O comando tira a permissão,
encerra as sessões e desativa o cadastro. O servidor e as regras do banco recusam a conta na hora, mesmo com o painel aberto.
Para isso, as regras publicadas precisam estar em dia (`npm run deploy:rules`).

### 4. Gestão de segredos

- As chaves da plataforma ficam só nas variáveis do servidor. As das lojas ficam no cofre, cifradas com AES-256-GCM, e o
  navegador não as lê.
- Ao iniciar, o servidor avisa nos registros (`security.secret_problem`) quando falta um segredo ou ele é fraco. O valor nunca
  aparece.
- `npm run seguranca:segredos` procura chave, senha e certificado nos arquivos. O teste SEG-11 faz o mesmo em todo pull request.

**Trocar a chave do cofre** (se ela vazou, ou uma vez por ano):

1. Gere a nova: `openssl rand -hex 32`.
2. No servidor, ponha a nova em `APP_ENCRYPTION_KEY` e a antiga em `APP_ENCRYPTION_KEY_PREVIOUS`. O sistema lê com as duas e
   grava com a nova.
3. Com as duas no terminal, rode `npm run seguranca:trocar-chave`, que só conta, e depois
   `npm run seguranca:trocar-chave -- --gravar`.
4. Rode de novo sem `--gravar`. Quando responder zero, apague `APP_ENCRYPTION_KEY_PREVIOUS`.

Uma cópia de segurança antiga continua cifrada com a chave antiga: guarde-a em lugar seguro por mais 4 semanas.

### 5. Validação do que chega

O servidor recusa corpo que não seja um objeto, com chave interna do JavaScript, caractere nulo ou níveis demais. Identificadores
só aceitam letras, números, `_` e `-`: uma barra apontaria para outro documento. Preço, estoque e total são sempre recalculados no
servidor.

### 6. Consultas parametrizadas

Não há SQL. As consultas ao Firestore passam os valores separados do comando, pela biblioteca oficial, e os identificadores são
conferidos antes de entrar no caminho do documento.

### 7. Cabeçalhos de segurança

`server/securityHeaders.ts`: só HTTPS, sem abrir dentro de outro site, sem adivinhar o tipo do arquivo, e câmera, microfone e
localização desligados. Plugins, troca da base do endereço e formulário para fora já são bloqueados. A lista completa de origens só
avisa, até o passo 5.

### 8. Busca de falhas nas bibliotecas

O GitHub roda `bun audit` em todo pull request e toda segunda-feira. Falha alta ou crítica barra. O Dependabot propõe as
atualizações uma vez por semana, mas ainda não abre alerta de falha para o bun: quem avisa é o "Dependency Scan". No computador:
`npm run seguranca:bibliotecas`.

### 9. Registro de ações

- Cada loja tem o seu histórico (`auditLogs`), agora também com a troca das chaves de pagamento, sem o valor delas.
- As ações do administrador geral ficam em `platformAuditLogs`: lojas, convites, acessos, contratação, contatos e segurança.
  Quando a mudança sai da tela, o registro entra no mesmo lote: ou os dois são gravados, ou nenhum. Quando sai do servidor, o
  registro vem logo depois. Se ele falhar, a mudança vale e o servidor avisa em `security.platform_audit_failed`.
- Ninguém altera nem apaga um registro pelo sistema.

### 10. WAF

O filtro do servidor recusa varredura de robôs (arquivos escondidos, WordPress, painéis de banco), tentativas conhecidas de
injeção, endereço longo demais e métodos que o sistema não usa. Procure `security.request_blocked` nos registros.

### 11. Cópias de segurança

**Restaurar.** O Google restaura em um banco novo, sem tocar no atual:

```bash
gcloud firestore backups list --format="table(name, database, state)"
gcloud firestore databases restore --source-backup=<nome da cópia> --destination-database=campopet-restaurado
```

Para voltar a um minuto exato dos últimos 7 dias, em horário universal (três horas a mais que Brasília):

```bash
gcloud firestore databases clone --source-database=projects/<projeto>/databases/<banco atual> \
  --snapshot-time=2027-01-15T13:20:00.00Z --destination-database=campopet-restaurado
```

Confira os dados. Para passar a usar o banco restaurado, troque `firestoreDatabaseId` em `firebase-applet-config.json` e o banco
em `firebase.json`, publique as regras e só então o sistema. Faça um ensaio por semestre: cópia que nunca foi restaurada não é
garantia.
