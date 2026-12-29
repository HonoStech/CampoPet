# Contratação pelo site

A loja nova escolhe o plano, preenche os dados da empresa, aceita os termos e paga no Checkout Pro do Mercado Pago. A loja só é criada depois que o pagamento é confirmado. Quem já usa o sistema contrata, renova, desiste e cancela em **Meu Plano & Uso**.

A contratação nasce fechada. Enquanto está fechada, a página de planos mostra o formulário de contato.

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

## Quando algo dá errado

| Situação | O que o sistema faz |
| --- | --- |
| O aviso do Mercado Pago não chega | Confere os pagamentos em aberto a cada 10 minutos |
| O link vence sem pagamento | Fecha o pedido. Um pagamento atrasado vira uma devolução para o administrador geral confirmar |
| O CNPJ ganhou outra loja durante o pagamento | Não cria a loja, e a devolução espera a confirmação do administrador geral |
| A pessoa desiste em 7 dias | Encerra o plano e pede a devolução ao Mercado Pago na hora. Sem saldo, tenta de novo a cada hora |
| Alguém contesta no cartão | Avisa o administrador geral. O acesso só cai se o banco devolver o valor |
| A loja encerra o plano anual | Mostra a conta antes, mantém o acesso até o fim do mês em curso e abre a devolução para o administrador geral confirmar |

As devoluções que esperam uma confirmação aparecem na aba **Contratação e cobrança**.
