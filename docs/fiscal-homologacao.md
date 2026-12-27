# Teste com a SEFAZ antes de emitir de verdade

Leva cerca de meia hora. Nada aqui tem valor fiscal, desde que o ambiente fique em **Homologação**.

**Nunca mande o certificado nem a senha por conversa, e-mail ou WhatsApp.** Os dois entram só na tela do sistema.

## Antes de começar

- Certificado A1 (arquivo `.pfx` ou `.p12`) do CNPJ da loja e a senha dele.
- Inscrição estadual ativa e autorizada a emitir NFC-e e NF-e. Em alguns estados é preciso pedir a liberação no site da SEFAZ; o contador sabe.
- Inscrição municipal, se a loja vende serviço (banho, tosa, consulta).
- Contador avisado: ele vai conferir as notas no fim.

## 1. Cadastro

No **Hub Fiscal**, aba **Empresa e certificado**:

1. Escolha o estado e o município da loja.
2. Preencha o endereço, a inscrição estadual e o regime tributário.
3. Se a loja já emitia por outro sistema, informe uma **série nova**. Repetir número é recusado.
4. Deixe **Ambiente da SEFAZ** em **Homologação** e toque em **Salvar cadastro**.
5. Envie o certificado e a senha em **Enviar certificado**.
6. Toque em **Testar conexão com a SEFAZ**. O esperado é "serviço em operação".

## 2. Notas de teste

| Faça | O que deve acontecer |
|---|---|
| Uma venda no caixa pedindo NFC-e | Nota autorizada, com protocolo. O QR Code abre no celular |
| Uma NF-e para um cliente com endereço | Nota autorizada e PDF com os dados certos |
| Uma carta de correção na NF-e | Aparece no histórico da nota |
| Cancelar a NFC-e logo em seguida (o prazo costuma ser de 30 minutos) | Situação "Cancelada" |
| Buscar em **Notas de compra** | Responde sem erro. Em homologação a lista costuma vir vazia |
| Uma nota em **Notas de serviço**, se a loja presta serviço | Autorizada, ou o aviso de que a prefeitura usa sistema próprio |

Se uma nota for recusada, o sistema mostra o código da SEFAZ e o que corrigir. Corrija o cadastro e envie de novo: o número não se perde.

## 3. Conferência do contador

Baixe o XML das notas de teste e mande ao contador. Ele confere NCM, CFOP, CST ou CSOSN, ICMS, PIS/COFINS e IBS/CBS.

Empresa do Simples: peça também as **alíquotas efetivas de IBS e CBS**, obrigatórias nas notas a partir de 01/03/2027.

## 4. Emissão automática

Na aba **Manual ou automática**, o proprietário escolhe em que momentos a nota sai, lê o termo, marca as confirmações e escreve o nome completo. Só ele pode ligar. O gerente também pode desligar.

Faça uma venda no caixa sem pedir nota: ela deve ser emitida sozinha. O que não sair fica em **Pendências**, com o motivo.

## 5. Produção

Só depois de tudo certo e do aval do contador:

1. Em **Empresa e certificado**, troque o ambiente para **Produção (com valor fiscal)** e confira os próximos números.
2. A emissão automática volta para manual. Leia o termo de novo para religar.
3. Em **Pendências**, tire da lista as vendas que foram só teste. Elas não viram nota sozinhas.
4. Faça a primeira venda, confira o QR Code no site da SEFAZ e guarde o XML.

## O que já foi conferido com os órgãos

Em 26/12/2026, no ambiente de homologação e **sem certificado de empresa**:

- Os 22 endereços usados pelo sistema responderam, e a identidade de cada servidor foi confirmada. O do Amazonas derrubou parte das tentativas.
- Em 9 deles (SP, RS, BA, SVRS, SVAN e Ambiente Nacional) foi possível conferir também os 42 caminhos dos serviços: todos existem e pedem o certificado da empresa.
- Nenhuma nota foi enviada. Autorização, cancelamento e nota de serviço só foram testados com um servidor simulado e com os esquemas oficiais.

## Para quem cuida do servidor

- `npm run fiscal:conexao` mostra quais órgãos este servidor alcança. Rode na hospedagem real: alguns órgãos só aceitam conexões do Brasil.
- O servidor reenvia as notas pendentes a cada minuto enquanto está no ar, desde que rode com `NODE_ENV=production`. Se a hospedagem o desliga quando ninguém usa, configure `FISCAL_TICK_SECRET` e um agendador que chame `POST /api/internal/fiscal/tick` a cada 5 minutos.
- Antes de desligar um emissor antigo, rode `npm run audit:producao`: ele lista as notas autorizadas cujo XML só existe no painel antigo.
