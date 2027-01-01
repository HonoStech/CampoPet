# Teste com a SEFAZ antes de emitir de verdade

Leva cerca de meia hora. Nada aqui tem valor fiscal, desde que o ambiente fique em **Homologação**.

**Nunca mande o certificado nem a senha por conversa, e-mail ou WhatsApp.** Os dois entram só na tela do sistema.

O **Hub Fiscal** mostra no alto o que ainda falta, e cada item leva à tela certa. O quadro some quando tudo o que é obrigatório estiver pronto.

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

Na aba **Impostos**, o proprietário responde uma vez, por categoria de produto, de preferência com o contador ao lado (no regime regular, incluindo a regra da base do ICMS a partir de 01/03/2027). Antes de confirmar, o sistema mostra o que muda em cada produto. Sem a tabela confirmada a venda é feita, mas a nota espera. O MEI não configura nada.

## 2. Notas de teste

| Faça | O que deve acontecer |
|---|---|
| Uma venda no caixa pedindo NFC-e | Nota autorizada, com protocolo. O QR Code abre no celular |
| Uma NF-e para um cliente com endereço | Nota autorizada e PDF com os dados certos |
| Uma carta de correção na NF-e | Aparece no histórico da nota |
| Cancelar a NFC-e logo em seguida (o prazo costuma ser de 30 minutos) | Situação "Cancelada" |
| Abrir **Notas de compra** | Responde sem erro. Em homologação a lista costuma vir vazia; veja o passo 5 |
| Uma nota em **Notas de serviço**, se a loja presta serviço | Autorizada, ou o aviso de que a prefeitura usa sistema próprio |

Se uma nota for recusada, o sistema mostra o código da SEFAZ e o que corrigir. Corrija o cadastro e envie de novo: o número não se perde.

## 3. Conferência do contador

Baixe o XML das notas de teste e mande ao contador. Ele confere NCM, CFOP, CST ou CSOSN, ICMS, PIS/COFINS e IBS/CBS. O que estiver errado na categoria ou no NCM se corrige na aba **Impostos**. O que for de um produto só, em **Catálogo**, no botão **Impostos** do produto.

Empresa do Simples: peça também as **alíquotas efetivas de IBS e CBS**, obrigatórias nas notas a partir de 01/03/2027.

## 4. Emissão automática

Na aba **Manual ou automática**, o proprietário escolhe em que momentos a nota sai, lê o termo, marca as confirmações e escreve o nome completo. Só ele pode ligar. O gerente também pode desligar.

Faça uma venda no caixa sem pedir nota: ela deve ser emitida sozinha. O que não sair fica em **Pendências**, com o motivo.

## 5. Notas contra o CNPJ da loja

Com o certificado instalado, o sistema busca de hora em hora as NF-e que os fornecedores emitiram contra o CNPJ da loja.

1. Em **Notas de compra**, toque em **Ativar notificações** e depois em **Enviar teste**. Repita em cada aparelho que deve avisar. No iPhone, antes é preciso adicionar o sistema à tela de início.
2. Escolha como dar a ciência:
   - **Manual** (padrão): cada nota nova abre uma janela no sistema e uma notificação no aparelho. O lojista toca em **Dar ciência** ou **Não reconheço**.
   - **Automática**: o proprietário lê o termo e aceita. O sistema dá a ciência, lança a compra no estoque, avisa, e alguém da loja toca em **Estou ciente**. Fica registrado quem leu e quando.
3. Peça a um fornecedor que emita uma NF-e de **homologação** contra o CNPJ da loja. Ela deve aparecer em até uma hora.

4. Lance a compra no estoque. O sistema soma nos produtos que já existem, calcula o custo e cria os novos com os impostos pela tabela da loja. Ele só pergunta o que a nota não prova, como quantas unidades vêm na caixa, e guarda a resposta para a próxima compra. O produto novo fica fora da venda até a loja dar o preço, a menos que o proprietário tenha escolhido o contrário na aba **Impostos**.

| Prazo, contado da autorização da nota | O que fazer |
|---|---|
| 10 dias | Dar ciência. Sem ela, a SEFAZ entrega só o resumo da nota, sem os produtos |
| 90 dias | Confirmar ou recusar a compra. Sem resposta, o Fisco pode considerar a compra confirmada |

O sistema avisa três dias antes do fim dos 10 e quinze dias antes do fim dos 90, mas nunca confirma nem recusa a compra sozinho.

Ele também avisa quando:

- uma nota não entrou sozinha no estoque: item que não é compra comum (bonificação, devolução, remessa), produto que o sistema não reconheceu com certeza, dúvida sobre quantas unidades vêm na caixa, custo muito diferente do anterior ou total que não fecha;
- a busca parou por algo que depende da loja, como certificado vencido;
- a SEFAZ está fora do ar há mais de 6 horas. A busca tenta de novo a cada 15 minutos e segue quando ela voltar.

Outro sistema, como o do contador, pode consultar o mesmo CNPJ. Nesse caso a SEFAZ às vezes bloqueia a consulta por uma hora; o sistema espera e busca as notas que faltaram.

A busca cobre as **NF-e**. Conhecimento de transporte (CT-e) e nota de serviço recebida (NFS-e) ainda não são captados.

## 6. Produção

Só depois de tudo certo e do aval do contador:

1. Em **Empresa e certificado**, troque o ambiente para **Produção (com valor fiscal)** e confira os próximos números.
2. A emissão automática volta para manual. Leia o termo de novo para religar.
3. Em **Pendências**, tire da lista as vendas que foram só teste. Elas não viram nota sozinhas.
4. Faça a primeira venda, confira o QR Code no site da SEFAZ e guarde o XML.
5. A ciência automática também volta para manual. A busca recomeça sozinha e traz as notas reais dos últimos 90 dias, aproximadamente.

## O que já foi conferido com os órgãos

Em 26/12/2026, no ambiente de homologação e **sem certificado de empresa**:

- Os 22 endereços usados pelo sistema responderam, e a identidade de cada servidor foi confirmada. O do Amazonas derrubou parte das tentativas.
- Em 9 deles (SP, RS, BA, SVRS, SVAN e Ambiente Nacional) foi possível conferir também os 42 caminhos dos serviços: todos existem e pedem o certificado da empresa.
- Nenhuma nota foi enviada. Autorização, cancelamento e nota de serviço só foram testados com um servidor simulado e com os esquemas oficiais.

## Para quem cuida do servidor

- `npm run fiscal:conexao` mostra quais órgãos este servidor alcança. Rode na hospedagem real: alguns órgãos só aceitam conexões do Brasil. Se um endereço aparecer como "SEM RESPOSTA", rode de novo: o do Amazonas, por exemplo, derruba parte das conexões.
- O servidor reenvia as notas pendentes e busca as notas de compra enquanto está no ar, desde que rode com `NODE_ENV=production`. Se a hospedagem o desliga quando ninguém usa, configure `FISCAL_TICK_SECRET` e um agendador que chame `POST /api/internal/fiscal/tick` a cada 5 minutos. O mesmo endereço também confere os pagamentos do plano, cancela os pedidos do site sem pagamento há 2 dias, repete as devoluções que falharam e apaga os registros de acesso com mais de 6 meses.
- Loja no Paraná: a NF-e em produção exige o código do responsável técnico (CSRT). A empresa do sistema pede o código na página da SEFAZ do estado e grava em `FISCAL_TECH_CSRT_PR`, no formato `01:CODIGO`, junto com os quatro campos `FISCAL_TECH_*`. Fora desse formato o código é ignorado, e o registro do servidor avisa (`fiscal.csrt.malformed`).
- As notificações não precisam de conta nem de chave externa: o servidor cria as próprias chaves no primeiro uso. Ele precisa alcançar `fcm.googleapis.com`, `*.push.services.mozilla.com`, `*.push.apple.com` e `*.notify.windows.com`, e o sistema precisa estar em HTTPS.
- Antes de publicar esta versão e antes de desligar um emissor antigo, rode `npm run audit:producao`. Ele lista:
  - as notas que o serviço antigo recebeu e não respondeu. Esta versão não recebe mais a resposta dele: veja no painel antigo se cada nota foi emitida e resolva em **Notas emitidas > Resolver**, com a chave de acesso ou com "A nota não existe no painel". Faça isso enquanto o painel antigo ainda abre;
  - as notas autorizadas e canceladas cujo XML só existe no painel antigo. Rode de novo depois de resolver as notas sem resposta: a que for encontrada pela chave também precisa do XML.
- Depois que uma loja emitir por esta versão, não volte o sistema para a anterior: ela não consulta nem conclui as notas enviadas direto à SEFAZ. Se algo der errado, pause a emissão no Hub Fiscal e publique uma correção.
- O certificado também muda de formato na primeira vez que esta versão o lê, mesmo que só para mostrar a configuração, e a versão anterior não lê o formato novo. Se for preciso voltar antes da primeira nota, envie de novo o arquivo .pfx de cada loja.
