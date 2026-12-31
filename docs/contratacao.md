# Contratação pelo site

A loja nova escolhe o plano, preenche os dados da empresa, aceita os termos e paga no Checkout Pro do Mercado Pago. A loja só é criada depois que o pagamento é confirmado. Quem já usa o sistema contrata, renova, desiste e cancela em **Meu Plano & Uso**.

A contratação nasce fechada. Enquanto está fechada:

- a página de planos mostra o formulário de contato;
- **as lojas que já usam o sistema também não conseguem pagar, renovar nem contratar adicional**, porque não há termo para aceitar. Abra a contratação no mesmo dia em que publicar esta versão.

## Antes de abrir

1. **Hospedagem**: grave `APP_URL` (com `https://`), `MERCADOPAGO_SAAS_ACCESS_TOKEN` e `MERCADOPAGO_WEBHOOK_SECRET`.
2. **Mercado Pago**: em *Suas integrações*, abra a aplicação e cadastre em *Webhooks*, no modo produção, o endereço `https://<seu site>/api/webhooks/mercadopago`. Marque **Pagamentos**, **Planos e assinaturas** e **Chargebacks (contestações)**. A chave que o painel mostrar é a `MERCADOPAGO_WEBHOOK_SECRET`.
3. **Regras do banco**: publique com `npm run deploy:rules`.
4. **Login do Google**: no console do Firebase, em *Authentication*, autorize o domínio do site. Sem isso ninguém consegue entrar para contratar.
5. **No sistema**: entre como administrador geral e abra a aba **Contratação e cobrança**. Preencha os dados da empresa que presta o serviço, leia o contrato, marque as confirmações e abra a contratação. O sistema não abre enquanto faltar um item.

Antes de divulgar, contrate o plano mais barato de verdade, com outra conta e um CNPJ seu que ainda não tenha loja no sistema, confira se a loja foi criada e desista em **Meu Plano & Uso**: o valor volta. É a única forma de provar o caminho inteiro com o Mercado Pago real.

Peça a um advogado que leia os termos antes de abrir. O texto está em `server/contractTermText.ts`. Ao mudar uma palavra, mude também `TERMS_VERSION`: quem já aceitou continua com a cópia que aceitou, e a próxima compra pede um aceite novo.

## Mudar um preço

Os preços dos planos e dos adicionais ficam em `src/lib/plans.ts`. O valor novo vale para quem contratar depois da publicação. Quem já contratou:

- paga o valor combinado até o fim do período, mesmo que mude os adicionais no meio dele;
- no pagamento único, vê o valor novo ao renovar e aceita os termos de novo antes de pagar;
- no cartão com cobrança automática, continua no valor autorizado até trocar um adicional ou aceitar um contrato novo.

## O que fica gravado

- **Aceite** (`contractAcceptances`): o texto completo dos termos e do anexo de dados, o código dele, cada confirmação, nome, cargo, conta, data, endereço de internet e navegador. A pessoa baixa a cópia em PDF.
- **Contrato** (`contracts`): plano, período, adicionais, valor e situação.
- **Acessos** (`accessLogs`): conta, endereço de internet e hora, por 6 meses, como pede o Marco Civil da Internet.

Só o servidor lê e grava essas coleções.

## O que depende de você

O sistema não envia e-mail. Estes avisos são feitos por você, pelo contato que a loja cadastrou:

| Quando | O que fazer |
| --- | --- |
| Retirada de um item contratado ou troca da empresa que presta o serviço | Avise com 30 dias de antecedência |
| Novo fornecedor com acesso aos dados dos clientes das lojas | Avise com 15 dias de antecedência |
| Suspensão de uma loja | Escreva o motivo e o prazo na hora de suspender: a tela da loja mostra os dois. Avise também por e-mail |
| Loja encerrada há 30 dias | Apague o certificado A1 dela, se a loja ainda não tirou: abra as Configurações Fiscais da loja e escolha remover o certificado |
| Loja encerrada há 90 dias | Avise por e-mail. Quinze dias depois, comece a apagar os dados e termine em até 60 dias. Guarde só o que a lei manda, e anote a data |
| Pedido de exclusão ou de cópia de dados | Responda por escrito e guarde o pedido e a resposta |
| Vazamento ou acesso indevido | Avise o proprietário da loja em até 2 dias úteis depois de confirmar. Guarde o registro por 5 anos |

## Quando algo dá errado

| Situação | O que o sistema faz |
| --- | --- |
| O aviso do Mercado Pago não chega | Confere os pagamentos em aberto a cada 10 minutos |
| O link vence sem pagamento | Fecha o pedido. Um pagamento atrasado vira uma devolução para o administrador geral confirmar |
| O CNPJ ganhou outra loja durante o pagamento | Não cria a loja, e a devolução espera a confirmação do administrador geral |
| A pessoa desiste em 7 dias | Encerra o plano e pede a devolução ao Mercado Pago na hora. Sem saldo, tenta de novo a cada hora |
| O Pix de um adicional é pago depois que o plano foi renovado, trocado ou venceu | Não libera o adicional, e a devolução espera a confirmação do administrador geral |
| A loja renova antes do vencimento sem um adicional que já pagou | Os dias já pagos do adicional viram dias a mais do plano |
| A loja quer renovar antes do vencimento com um adicional que ainda não tem | Pede para contratar o adicional antes, pagando só os dias que faltam |
| Alguém contesta no cartão | Avisa o administrador geral. O acesso só cai se o banco devolver o valor |
| A loja encerra o plano anual | Mostra a conta antes, mantém o acesso até o fim do mês em curso e abre a devolução para o administrador geral confirmar |

As devoluções que esperam uma confirmação aparecem na aba **Contratação e cobrança**.
