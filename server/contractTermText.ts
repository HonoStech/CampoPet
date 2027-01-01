/**
 * Textos do contrato de assinatura. Mudou alguma palavra? Troque `TERMS_VERSION`: quem já aceitou continua com a versão dele.
 * `# ` é título, `## ` é cláusula, `**` é trecho em destaque, `{{nome}}` é preenchido em `contractTerms.ts`.
 */
import type { FeatureKey } from '../src/types/domain.ts';

export const TERMS_VERSION = '2027-01-v7';

/** O que cada recurso do plano faz e o que ele não faz. É a lista de itens contratados. */
export const FEATURE_TERMS: Record<FeatureKey, string> = {
  pdv_offline:
    'Registro de vendas pelo navegador, inclusive sem internet: a venda fica guardada no aparelho e é enviada quando a conexão volta. Sem internet não é possível abrir o caixa, gerar QR Code Pix nem emitir nota.',
  bulk_fractioning:
    'Venda por peso e conversão de embalagem fechada em estoque a granel. O saldo a granel não guarda o lote nem a validade da embalagem de origem.',
  fefo_batches:
    'Controle de lotes e validade, com aviso de vencidos e do que vence em até 30 dias. No caixa, sai primeiro o lote que vence antes, e lote vencido não é vendido. Pedidos do catálogo baixam o saldo sem escolher o lote.',
  customers_pets:
    'Cadastro de clientes, pets (com a data da próxima vacina) e propriedades rurais, com exportação dos dados do cliente e anonimização a pedido. O sistema não envia lembretes ao cliente.',
  register_cash_control: 'Abertura, entradas e retiradas de dinheiro e fechamento de caixa, com o total vendido no turno.',
  basic_reports:
    'Painel com estoque abaixo do mínimo, lotes vencidos ou a vencer, últimas movimentações, fiado em aberto e total vendido em cada turno. Não inclui relatório de vendas por período.',
  crediario_caderneta:
    'Venda fiado para cliente cadastrado, com saldo devedor e registro dos recebimentos. O sistema não envia cobrança ao cliente.',
  fiscal_nfce_nfe:
    'Emissão de NFC-e e NF-e enviadas à SEFAZ do estado com o certificado digital A1 da loja, e de NFS-e pelo sistema nacional, onde o município aceita. Os impostos de cada item saem de uma tabela que o proprietário confere e confirma na primeira configuração: os produtos cadastrados depois e os que chegam por nota de compra seguem a tabela pelo NCM. Os casos que o sistema não atende estão na cláusula 14.',
  supplier_xml_auto_import:
    'Busca automática das NF-e emitidas contra o CNPJ da loja, com aviso, ciência, confirmação ou recusa, e entrada dos itens no estoque com custo, lote e validade, quando o fornecedor informa. Se a nota deixa dúvida sobre o produto ou sobre quantas unidades vêm na embalagem, o sistema pergunta à loja antes de lançar. Produto novo fica fora da venda até a loja dar o preço, salvo se o proprietário escolher vender com a margem dele. Começa depois que a loja envia o certificado A1 e escolhe o ambiente de produção. A ciência e a entrada sem confirmação dependem de um aceite próprio do proprietário.',
  peripherals_scale_thermal:
    'Leitura de etiqueta de balança EAN-13 com o peso no código e, no Chrome ou Edge de computador, leitura de balança serial ou USB compatível. Impressão do cupom pelo navegador em bobina de 80 mm.',
  financial_module:
    'Lançamento e baixa de contas a pagar e a receber da loja, junto com o fiado do caixa. Não inclui conciliação bancária nem integração contábil.',
  predictive_repurchase: 'Lista de clientes sem compra há 20 dias ou mais, ou com fiado em aberto.',
  multi_store:
    'Mais de uma loja da mesma empresa na mesma conta. O proprietário troca de loja sem novo login. Gerente, caixa e estoquista trabalham em uma loja só. Cada loja tem estoque, caixa, clientes e notas próprios, e os números são mostrados por loja. É possível transferir saldo de estoque entre elas, com o lote, a validade e o custo; a transferência não emite nota.',
  tax_audit_intelligence:
    'Conferência do cadastro fiscal dos produtos: aponta NCM ausente ou inválido e itens para revisar com o contador. Não substitui o contador.',
  advanced_reports: 'Curva ABC dos produtos pelo valor em estoque e valor perdido com lotes vencidos.',
};

/** Recursos que todo plano tem e que não dependem de uma chave no sistema. */
export const COMMON_TERMS = [
  'Catálogo on-line em um endereço próprio, com pedidos feitos pelos clientes da loja.',
  'Quatro perfis de acesso: proprietário (na tela, "Proprietário / Admin"), gerente, caixa e estoquista, com permissões fixas. Não há permissão personalizada por pessoa.',
];

/** Trechos que limitam direitos ou geram cobrança saem em destaque, como pede o Código de Defesa do Consumidor (art. 54, § 4º). */
export const TERMS_TEXT = `# Termos de Uso e Contrato de Assinatura do CampoPet
## Resumo do seu pedido
- Plano: {{plano}}
- Período: {{ciclo}}
- Valor por mês: {{valor_mensal}}
- Total cobrado agora: {{valor_cobrado}}
Leia com atenção. Estes pontos limitam direitos ou geram cobrança:
- **O plano mensal é pago por você, um mês por vez, e não renova sozinho (cláusula 4).**
- **O plano anual é cobrado sozinho a cada 12 meses, até você cancelar (cláusula 4).**
- **Se o plano vencer, você tem 5 dias úteis de tolerância no mensal e 15 dias úteis no anual. Depois, as funções são bloqueadas (cláusula 5).**
- **Você pode desistir em até 7 dias e receber tudo de volta (cláusula 7).**
- **Depois dos 7 dias, o plano mensal não devolve o mês em curso. O plano anual devolve os meses inteiros não usados (cláusula 8).**
- **Mudar de plano começa um período novo. Os dias já pagos do plano anterior viram dias do novo (cláusula 11).**
- **Ao atingir o limite mensal de notas, a emissão para (cláusula 2).**
- **Os dados fiscais são da loja e devem ser conferidos com o contador, que também verifica a comunicação com a SEFAZ (cláusula 13).**
- **Há notas que o sistema não emite (cláusula 14).**
- **Nossa responsabilidade tem um limite em dinheiro, com exceções (cláusula 17).**
## 1. Quem são as partes
1.1. Prestador: {{prestador_nome}}, {{prestador_documento}}, com endereço em {{prestador_endereco}}. Contato: {{prestador_contato}}. Neste texto, chamamos de "CampoPet" ou "nós".
1.2. Contratante: a empresa ou pessoa identificada na tela de contratação. Neste texto, chamamos de "você" ou "loja".
1.3. Quem aceita este contrato declara ter 18 anos ou mais e ter poderes para contratar em nome da loja.
1.4. Fazem parte deste contrato o resumo do pedido, estes termos, o Anexo de Segurança e Proteção de Dados e o comprovante de aceite. O comprovante traz os dados da loja e de quem aceitou.
1.5. Se a lei considerar você consumidor, todos os direitos do Código de Defesa do Consumidor continuam valendo. Nada aqui reduz esses direitos.
## 2. O que você contrata
2.1. Você contrata o direito de usar o CampoPet durante o período pago. O CampoPet é um sistema de gestão pela internet para pet shops e lojas agropecuárias.
2.2. Plano contratado: {{plano}}. Período: {{ciclo}}.
2.3. Itens incluídos:
{{itens}}
2.4. Limites do plano:
{{limites}}
2.5. Adicionais contratados:
{{adicionais}}
2.6. Os limites de caixas, pessoas e notas são da empresa inteira. Eles somam todas as lojas dela. No limite de pessoas entram quem tem acesso e cada convite em aberto. Cancelar o convite ou desligar o acesso libera a vaga.
2.7. Quando o plano diz "ilimitado", não há cobrança por quantidade. Existe um teto técnico de 500 pessoas por empresa, contando os convites em aberto. Se precisar de mais, fale com a gente.
2.8. **O limite de notas é mensal e não acumula para o mês seguinte. Ao atingir o limite, o sistema para de emitir notas até o mês virar, ou até você mudar de plano ou contratar mais notas, quando essa opção existir para o seu plano.**
2.9. Para usar o sistema, você precisa de internet, de um navegador atualizado e de uma conta do Google.
2.10. Podemos melhorar telas e funções. Não retiramos item contratado durante o período já pago. Se isso for inevitável, avisamos com 30 dias de antecedência e devolvemos o valor proporcional.
## 3. O que não está incluído
3.1. Não fazem parte do plano:
a) contabilidade, cálculo e pagamento de impostos da loja, SPED, eSocial e SNGPC;
b) o certificado digital A1, que a loja compra de uma certificadora;
c) computador, celular, impressora, balança, internet e energia;
d) envio automático de mensagens por WhatsApp, SMS ou e-mail aos clientes da loja;
e) integração com o SIPEAGRO ou com outros programas, salvo a que estiver escrita nos itens contratados;
f) tarifas de bancos e de empresas de pagamento nas vendas da loja;
g) cadastro inicial, migração de dados, treinamento e visita técnica, salvo acordo por escrito.
## 4. Preço e pagamento
4.1. O valor por mês é {{valor_mensal}}. O total cobrado agora é {{valor_cobrado}}. Os impostos do nosso serviço já estão no preço. O desconto do período anual vale para o plano; os adicionais são cobrados pelo preço mensal vezes 12.
4.2. O pagamento é processado pelo Mercado Pago. Nós não recebemos nem guardamos o número do seu cartão.
4.3. **Plano mensal: pagamento feito por você a cada mês, na página do Mercado Pago (Checkout Pro). Não há cobrança automática. Para continuar, você faz um novo pagamento até o vencimento.** Na página do Mercado Pago, você escolhe entre os meios que aparecem lá, como Pix, cartão, boleto ou saldo. Nos dois planos, um adicional contratado no meio do período é pago por Pix.
4.4. **Plano anual: cobrança automática, que você autoriza na página do Mercado Pago. O valor dos 12 meses é cobrado de uma vez, logo depois da autorização, e de novo a cada 12 meses, até você cancelar. Você pode cancelar quando quiser (cláusula 8).** A cobrança sai do cartão que você cadastrar lá, ou de outro meio que o Mercado Pago oferecer e você escolher, como o saldo da conta. Avisamos na tela 30 dias antes da renovação, e de novo quando faltam 15, 10 e 5 dias. Quem autorizou a cobrança automática mensal em um contrato anterior continua com ela até cancelar ou mudar de contrato.
4.5. O parcelamento, quando aparecer, é oferecido pelo Mercado Pago ou pelo banco. Os juros, se houver, são cobrados por eles e aparecem na tela antes de você confirmar.
4.6. O plano é liberado quando o Mercado Pago confirma o pagamento. Pagamento em análise ainda não libera o plano. No plano anual, só autorizar a cobrança também não libera: a primeira cobrança precisa ser aprovada. Se ela for recusada, o Mercado Pago pode tentar de novo por até 10 dias. O link de pagamento vale por 3 dias. O Pix ou o boleto gerado nele pode ser pago até a data que aparece nele. Se nada for pago até lá, o pedido perde o efeito e você não deve nada.
4.7. Emitimos a nota fiscal do nosso serviço com os dados informados na contratação.
4.8. Se houver cobrança repetida ou a mais, devolvemos o valor. Se recebermos o pagamento e não pudermos liberar o plano, devolvemos tudo. Você também tem os direitos que a lei prevê para cobrança indevida.
## 5. Vigência, vencimento e bloqueio
5.1. O período começa na confirmação do pagamento. Ele dura 1 mês no plano mensal e 12 meses no plano anual.
5.2. Se você renovar o mesmo plano e o mesmo período antes do vencimento, o novo período é somado ao atual. Você não perde dias. Se pagar depois do vencimento, o novo período começa no dia do pagamento.
5.3. A data de vencimento aparece na tela Meu Plano & Uso. Quem administra a loja também vê um aviso no sistema. No plano mensal pago por você, ele aparece a partir de 10 dias antes do vencimento. No plano anual, ele aparece a partir de 30 dias antes do vencimento ou da cobrança automática, e de novo quando faltam 15, 10 e 5 dias e no próprio dia.
5.4. **Depois do vencimento, você tem uma tolerância para pagar, com o sistema funcionando: de 5 dias úteis no plano mensal e de 15 dias úteis no plano anual. Depois desse prazo, as funções do plano são bloqueadas. Isso inclui abrir caixa, registrar venda no caixa e emitir notas.** Dia útil é de segunda a sexta-feira, sem contar feriado nacional. A contagem começa no primeiro dia útil depois do vencimento, e o último dia vale até o fim. Se você encerrou o plano anual antes do fim (cláusula 8), a tolerância é de 5 dias corridos.
5.5. O bloqueio não apaga os seus dados. O acesso volta quando o novo pagamento é confirmado. Os prazos de guarda estão na cláusula 21.
5.6. Não cobramos multa nem juros pelo atraso. Também não cobramos os dias em que o sistema ficou bloqueado.
5.7. Mesmo com o plano bloqueado, os documentos fiscais e os dados continuam sendo seus, e o XML e o PDF das notas continuam disponíveis para baixar. Se a tela não deixar, peça por {{prestador_contato}}. Entregamos sem custo em até 5 dias úteis.
## 6. Teste grátis
6.1. Quando oferecido, o teste grátis dura 20 dias e vale uma vez por empresa.
6.2. No teste valem os recursos e os limites do plano Essential.
6.3. O teste não pede cartão e não vira cobrança sozinho.
6.4. **Ao fim do teste, as funções são bloqueadas sem tolerância, até você contratar um plano.** Os dados cadastrados continuam lá se você contratar.
## 7. Desistência em até 7 dias
7.1. **Você pode desistir da compra em até 7 dias corridos. Não precisa dar motivo e não paga multa. Isso vale também para empresas e mesmo que você já tenha usado o sistema.**
7.2. O prazo conta a partir do dia seguinte à confirmação do pagamento. Se o último dia cair em fim de semana ou feriado, vale até o próximo dia útil.
7.3. O direito vale para a contratação, para cada renovação, para a mudança de plano e para cada adicional. Na cobrança automática, vale para cada cobrança.
7.4. Para desistir, use a tela Meu Plano & Uso, no próprio sistema, ou escreva para {{prestador_contato}}. Basta dizer que quer desistir da compra. Confirmamos o recebimento na hora em que o pedido chega pela tela.
7.5. Devolvemos tudo o que você pagou naquele pedido, pelo mesmo meio de pagamento. Pedimos a devolução ao Mercado Pago assim que recebemos o seu pedido, e no máximo em 2 dias úteis. No Pix, o valor volta para a conta de quem pagou. No cartão, o crédito aparece na fatura conforme o prazo do banco. Nos outros meios, vale a regra do Mercado Pago.
7.6. Se houver cobrança automática, ela é cancelada junto.
7.7. Com a desistência, o plano daquele pedido termina. Se você desistir só de uma renovação, de uma mudança de plano ou de um adicional, o que já estava pago antes continua valendo até o fim.
7.8. As notas fiscais que a loja já emitiu continuam válidas. A cópia dos seus dados segue a cláusula 21.
## 8. Cancelamento depois dos 7 dias
8.1. Você pode cancelar quando quiser, sem multa, na tela Meu Plano & Uso ou por {{prestador_contato}}.
8.2. No plano mensal pago por você, basta não renovar. Não haverá nova cobrança.
8.3. Na cobrança automática, o cancelamento impede as próximas cobranças.
8.4. **Plano mensal: você usa o sistema até o fim do período pago. Não há devolução do mês em curso.**
8.5. **Plano anual: você pode escolher usar até o fim dos 12 meses ou encerrar antes. Se encerrar antes, devolvemos os meses inteiros ainda não usados. A conta é: total pago, dividido por 12, vezes os meses inteiros que faltam.** Nesse caso, o acesso vai até o fim do mês em curso. Exemplo: quem cancela durante o 5º mês recebe de volta 7 meses.
8.6. A devolução do plano anual é feita em até 10 dias depois do pedido.
8.7. Se o cancelamento acontecer por falha nossa que não corrigimos, devolvemos tudo o que não foi usado, inclusive os dias do mês em curso.
## 9. Reembolso e contestação no cartão
9.1. A devolução vai para o mesmo meio de pagamento e para quem pagou.
9.2. O Mercado Pago tem prazo para devolver pelo mesmo meio. Depois desse prazo, devolvemos por Pix ou transferência para conta em nome da loja.
9.3. Se você não reconhecer uma cobrança, fale com a gente. Você também pode contestar a cobrança no seu banco. Isso é um direito seu.
9.4. Enquanto a contestação estiver aberta, não fazemos outra devolução do mesmo pagamento. É só para o valor não ser devolvido duas vezes.
9.5. **Se o banco devolver o valor a você, o período daquele pagamento deixa de estar pago. Sem outro período pago, as funções são bloqueadas, e a tela mostra o motivo.**
9.6. Se a devolução atrasar por nossa causa, corrigimos o valor pelo IPCA e pagamos os juros previstos em lei.
## 10. Reajuste
10.1. O preço não muda durante o período já pago.
10.2. **No plano mensal pago por você, cada renovação é uma compra nova, pelo preço da data dela. Se o preço mudou, a tela mostra o novo valor e pede um novo aceite antes de você pagar.** Se você não concordar, basta não renovar. Não há multa.
10.3. **Na cobrança automática, o valor continua o que você autorizou. Ele só muda se você contratar ou desligar um adicional, ou se aceitar um novo contrato.**
## 11. Mudança de plano e adicionais
11.1. Você pode mudar de plano ou de período quando quiser. A tela mostra o valor antes de você pagar.
11.2. **A mudança começa um período novo na confirmação do pagamento, e o valor cobrado é o valor cheio do novo plano. Os dias já pagos que faltavam no plano anterior não são devolvidos em dinheiro: eles viram dias a mais no novo plano, na proporção dos preços.** Exemplo: 10 dias de um plano de R$ 100 por mês viram 5 dias de um plano de R$ 200 por mês.
11.3. Se o novo plano tiver limite de pessoas ou de lojas menor que o uso da empresa, a tela mostra o que ajustar antes de pagar. Com menos caixas, os que já estão abertos continuam até fechar. Nada é apagado por causa da mudança. Sem o módulo fiscal, a tela de notas continua aberta só para consultar e baixar as notas da loja.
11.4. Ao contratar um adicional no meio do período, você paga só a parte dos dias que faltam até o vencimento. O adicional é liberado quando o pagamento é confirmado. Na renovação seguinte, ele entra no valor do plano. Antes de cobrar, a tela mostra o valor de agora e o valor por mês, e pede a sua confirmação. Guardamos essa confirmação, e você pode baixar a cópia.
11.5. **Ao desligar um adicional, ele sai na hora e deixa de ser cobrado na próxima renovação. Os dias já pagos dele não são devolvidos em dinheiro: eles viram dias a mais do plano, na proporção dos preços. Por isso, um adicional já desligado não entra na desistência da cláusula 7.** Sem o módulo fiscal, vale o fim da cláusula 11.3.
## 12. Contas e usuários
12.1. O acesso é feito com conta do Google com e-mail confirmado. Cuide da sua senha e ligue a verificação em duas etapas do Google.
12.2. O proprietário da loja convida os usuários e escolhe a função de cada um. Cada pessoa usa a própria conta.
12.3. Retire logo o acesso de quem saiu da equipe.
12.4. Só o proprietário pode contratar, mudar de plano e cancelar. Proprietário é toda pessoa com o perfil "Proprietário / Admin". Dê esse perfil só a quem pode decidir pela empresa.
12.5. A loja responde pelo que os usuários dela fazem no sistema. Isso não vale quando o acesso indevido acontecer por falha nossa.
12.6. Se suspeitar de acesso indevido, avise a gente na hora.
## 13. Responsabilidades da loja na parte fiscal
13.1. **A loja é responsável pelas notas que emite. O sistema monta, assina e envia a nota com os dados que a loja cadastrou.**
13.2. **Cabe à loja informar e manter corretos o CNPJ, a inscrição estadual, o regime de impostos e, em cada produto, o NCM e a origem. O sistema sugere os impostos dos itens em uma tabela, pelo NCM. A tabela só vale depois que o proprietário confere e confirma, e a loja pode mudar os impostos de um produto. O MEI usa uma tabela fixa, que não pede confirmação. O que for digitado no produto é responsabilidade da loja. Confira a tabela com o seu contador antes da primeira nota, quando o sistema pedir a revisão e sempre que a lei ou o cadastro mudar.**
13.3. Os avisos e sugestões do sistema ajudam, mas não substituem o contador.
13.4. Venda registrada não é nota emitida. A nota só vale depois de autorizada. Confira a situação de cada nota e corrija as que forem recusadas.
13.5. Os prazos para cancelar, corrigir ou inutilizar notas são da loja.
13.6. Sobre o certificado digital A1:
a) envie só o certificado da sua própria empresa;
b) você nos autoriza a usar o certificado apenas para assinar e enviar documentos fiscais da loja e para consultar notas emitidas contra o CNPJ dela;
c) o certificado e a senha ficam guardados com criptografia;
d) **renove antes do vencimento. Com o certificado vencido, o sistema não emite notas;**
e) o proprietário pode remover o certificado do sistema quando quiser;
f) se suspeitar de vazamento, peça à certificadora para cancelar o certificado.
13.7. A emissão automática de notas só é ligada com um aceite separado do proprietário, no Hub Fiscal, aba "Manual ou automática". Ela vale para NFC-e e NF-e. A nota de serviço (NFS-e) é sempre manual.
13.8. O sistema pode buscar as notas de compra emitidas contra o CNPJ da loja. A entrada automática só é ligada com um aceite separado do proprietário. Com ela, o sistema registra a ciência, lança no estoque as compras comuns sem dúvida, atualiza o custo e os dados fiscais dos produtos e cadastra os que a loja ainda não tem. Nota com dúvida espera a loja. **Dar ciência não é confirmar a compra. A loja precisa confirmar ou recusar cada nota no prazo da lei. Hoje são 90 dias, contados da autorização da nota. Sem resposta, o Fisco pode considerar a compra confirmada.**
13.9. **Guarde também uma cópia dos arquivos XML fora do sistema. O dever de guardar é da loja, pelo prazo da lei. Em regra, são pelo menos 5 anos.**
13.10. Nos produtos controlados, cabe à loja conferir a receita, preencher o registro e enviar os relatórios aos órgãos. O sistema não envia esses relatórios.
13.11. Na loja virtual, cabe à loja responder por produtos, preços, estoque, entrega, troca e atendimento aos clientes dela. O dinheiro das vendas vai direto para a conta da loja na empresa de pagamento que ela contratou. Nós não recebemos esse dinheiro.
13.12. **Antes da primeira nota com valor fiscal, a loja deve pedir ao contador que verifique a comunicação com a SEFAZ.** O contador confere o credenciamento da loja, o resultado do botão "Testar conexão com a SEFAZ", no Hub Fiscal, e uma nota emitida no ambiente de testes: ela precisa ser autorizada, e o QR Code da NFC-e precisa abrir a consulta no site da SEFAZ. **Se trocar o certificado, o CNPJ, o estado ou o regime de impostos, a loja deve pedir nova verificação.** Nesse caso, bastam o credenciamento, o botão e a conferência da primeira nota emitida depois da troca. Essa verificação não tira a nossa obrigação de corrigir as falhas do sistema (cláusula 15.3).
## 14. Limites do serviço fiscal
14.1. A emissão de notas depende do plano, do certificado A1 válido e do credenciamento da loja nos órgãos do Fisco.
14.2. **Hoje o sistema não faz:**
a) **nota de venda com ICMS por substituição tributária a calcular pela loja, inclusive na venda para outro estado de produto que chegou com esse imposto já pago;**
b) **diferença de alíquota de ICMS (DIFAL) em venda para outro estado, quando a loja é do regime normal;**
c) **nota de empresa do Simples Nacional que passou do sublimite do estado;**
d) **nota de serviço (NFS-e) em cidade com sistema próprio, quando a loja é do regime normal;**
e) **nota de serviço (NFS-e) de empresa do Simples Nacional a partir de 1º de março de 2027;**
f) **recebimento de conhecimento de transporte (CT-e) e de nota de serviço emitidos contra a loja;**
g) **mais de uma troca na resposta dada a uma nota de compra, como confirmar, recusar e confirmar de novo;**
h) **devolução de nota com substituição tributária destacada, IPI ou adiamento do imposto (diferimento), ou emitida quando a loja estava em outro regime de impostos;**
i) **a partir de 1º de março de 2027, venda para produtor rural ou empresa com inscrição estadual de produto que tenha adiamento do IBS e da CBS;**
j) **os campos do preço final ao consumidor que a Nota Técnica 2026.012 passa a exigir em 2027, até o órgão publicar o formato e nós atualizarmos o sistema.**
14.3. Nesses casos, a loja precisa usar outro meio. Quando o sistema percebe o caso pelos dados da nota, ele recusa e diz o motivo. **Se a sua loja se encaixa em algum item desta lista, fale com o contador antes de emitir.**
14.4. Dependemos dos sistemas da SEFAZ, da Receita Federal e das prefeituras. Se eles pararem ou mudarem as regras, a emissão pode parar até o ajuste.
14.5. Quando a lei mudar, trabalhamos para adaptar o sistema. Se a mudança impedir o uso de item contratado, vale a cláusula 2.10.
## 15. Disponibilidade e suporte
15.1. Trabalhamos para manter o sistema no ar todos os dias. Não prometemos funcionamento sem nenhuma parada.
15.2. Avisamos as paradas programadas no sistema ou por e-mail, sempre que possível.
15.3. Se uma falha nossa impedir o uso, você tem direito à correção e ao desconto proporcional dos dias parados. Os outros direitos que a lei garante continuam valendo.
15.4. O suporte é feito por {{prestador_contato}}. Respondemos em até 5 dias. Não há atendimento 24 horas.
15.5. O suporte tira dúvidas de uso e corrige falhas do sistema. Ele não define a tributação dos produtos.
## 16. Uso sem internet
16.1. O caixa pode registrar vendas sem internet. Elas ficam guardadas no aparelho e são enviadas quando a internet volta.
16.2. **Se o aparelho for perdido, formatado ou tiver os dados do navegador apagados antes do envio, as vendas que estavam só nele se perdem.**
16.3. Sem internet no aparelho, a nota só é emitida depois que a venda chega ao sistema. Se a SEFAZ estiver fora do ar, a nota pode sair em contingência, quando a regra do estado permitir, e ser enviada depois.
16.4. Use só aparelhos de confiança e saia da conta ao terminar. Enquanto a conta está aberta, parte dos dados fica guardada no navegador. As vendas que ainda não foram enviadas continuam no aparelho mesmo depois de sair.
## 17. Nossa responsabilidade e o limite dela
17.1. Respondemos por entregar o que foi contratado, por corrigir as falhas do sistema e pelos danos que causarmos ao descumprir este contrato ou a lei.
17.2. Não respondemos por dano causado apenas por:
a) dado errado ou incompleto informado pela loja;
b) falta de internet, de energia ou defeito em aparelho da loja;
c) parada ou mudança de regra da SEFAZ, da Receita Federal, da prefeitura ou de outro órgão público;
d) uso do sistema contra estes termos;
e) acontecimento que ninguém poderia evitar.
17.3. Se uma multa do Fisco vier de erro do sistema, e não dos dados informados, ela entra nos danos que indenizamos.
17.4. **Quando o contratante é empresa, nossa indenização total fica limitada ao maior destes valores: tudo o que você pagou nos 12 meses antes do fato, ou 12 vezes o valor mensal do seu plano. O limite soma todos os danos, inclusive o que a loja deixou de ganhar.**
17.5. O limite existe porque o preço do sistema é baixo perto do movimento de uma loja, e porque é a loja que define os dados fiscais e confere as notas.
17.6. **O limite não vale para dano causado de propósito ou por descuido grave, para devolução de valores pagos, para direitos das pessoas sobre os dados pessoais delas e para outros casos em que a lei não permite limitar.**
## 18. Propriedade intelectual
18.1. O CampoPet, a marca, o código e as telas são do prestador. Você recebe uma licença de uso, sem exclusividade, durante o período pago.
18.2. A versão em uso é sempre a mais nova que publicamos. A validade técnica acompanha o período pago. Durante ele, mantemos o sistema funcionando e damos suporte técnico.
18.3. Os dados que a loja cadastra são da loja. Nós só usamos esses dados para prestar o serviço.
18.4. A loja garante que pode usar as marcas, fotos e textos que coloca no sistema.
## 19. Uso proibido e suspensão
19.1. É proibido:
a) usar o sistema para atividade ilegal, nota falsa ou sonegação;
b) usar certificado, CNPJ ou dados de outra pessoa ou empresa sem autorização;
c) tentar ver dados de outra loja, ou burlar limites e bloqueios;
d) copiar, revender, alugar ou tentar extrair o código do sistema, salvo quando a lei permitir;
e) enviar vírus, sobrecarregar o sistema ou coletar dados com robôs;
f) publicar na loja virtual conteúdo ilegal ou que viole direito de alguém;
g) cadastrar dados pessoais sem motivo permitido em lei.
19.2. **Podemos suspender o acesso em caso de uso proibido, de risco à segurança ou de ordem de autoridade.** Explicamos o motivo e damos prazo para corrigir. O motivo e o prazo aparecem na tela do proprietário. Em caso urgente, suspendemos primeiro e explicamos em seguida. Você pode pedir a revisão da decisão por {{prestador_contato}}. A suspensão dura só o necessário.
19.3. Qualquer pessoa pode avisar sobre conteúdo ilegal em uma loja virtual por {{prestador_contato}}. Analisamos o aviso, ouvimos a loja quando for possível e informamos a decisão.
## 20. Dados pessoais e sigilo
20.1. O Anexo de Segurança e Proteção de Dados explica quais dados tratamos, para quê, com quem e por quanto tempo.
20.2. A loja é a controladora dos dados dos clientes dela. O CampoPet trata esses dados por ordem da loja.
20.3. Não vendemos os dados da loja nem dos clientes dela. Também não usamos esses dados para anúncios.
20.4. Mantemos sigilo sobre as informações da loja, mesmo depois do fim do contrato.
20.5. Dúvidas e pedidos sobre dados pessoais: {{encarregado}}.
## 21. Fim do contrato e devolução dos dados
21.1. O contrato termina:
a) quando o período acaba, a tolerância da cláusula 5.4 passa e não há renovação;
b) por desistência ou cancelamento;
c) por descumprimento grave de uma das partes, se não for corrigido em 15 dias depois do aviso;
d) se encerrarmos o CampoPet, com aviso de 90 dias e devolução do que não foi usado.
21.2. Antes do fim, baixe os arquivos XML e os relatórios que a tela oferece.
21.3. **Por 90 dias depois do fim do contrato, você pode pedir uma cópia dos dados da loja por {{prestador_contato}}. Entregamos em até 15 dias, sem custo, em formato comum (XML, CSV ou JSON).**
21.4. **Passados os 90 dias, avisamos por e-mail. Quinze dias depois do aviso, começamos a apagar os dados da loja. A exclusão termina em até 60 dias.** Só fica o que a lei manda ou permite guardar, como o contrato, o aceite e as cobranças.
21.5. Se você contratar de novo antes da exclusão, os dados voltam a ficar disponíveis.
21.6. Continuam valendo depois do fim as regras sobre sigilo, dados pessoais, propriedade intelectual, responsabilidade e foro.
## 22. Mudança destes termos
22.1. Podemos atualizar estes termos. A versão nova vale a partir da sua próxima compra: a tela mostra o contrato e pede um novo aceite antes do pagamento. Até lá, vale a versão que você aceitou.
22.2. **Mudança que reduza direitos, crie cobrança ou amplie o uso de dados só vale com um novo aceite seu. Ela não atinge o período já pago.**
22.3. Se você não aceitar, pode usar o período pago com a versão antiga ou cancelar. No cancelamento por esse motivo, devolvemos o que não foi usado.
22.4. Mudança exigida por lei vale na data que a lei fixar.
22.5. As versões antigas ficam guardadas. Você pode pedir a versão que aceitou.
## 23. Aceite eletrônico
23.1. Você aceita este contrato marcando as caixas de confirmação e clicando em "Aceitar e ir para o pagamento", com a sua conta conectada.
23.2. Antes de pagar, a tela mostra o resumo do pedido. Você pode voltar e corrigir.
23.3. No aceite, gravamos o texto completo, a versão, um código que prova que o texto não mudou, a data e a hora, o endereço IP com a porta, o navegador, a conta usada, o nome e o cargo de quem aceitou e os dados da loja.
23.4. As partes aceitam esse registro como prova da contratação, como permite a Medida Provisória 2.200-2/2001, art. 10, § 2º. Você continua podendo apresentar outras provas.
23.5. Uma cópia do contrato aceito fica disponível para você baixar e guardar. Você também pode pedir a cópia por {{prestador_contato}}.
## 24. Avisos
24.1. Mandamos os avisos deste contrato pelo sistema ou para o e-mail da conta do proprietário. Mantenha esse e-mail ativo.
24.2. Você fala com a gente por {{prestador_contato}}. Dúvida, reclamação, suspensão, cancelamento e desistência podem ser pedidos por esse contato.
## 25. Regras gerais
25.1. Se uma cláusula for considerada inválida, as outras continuam valendo.
25.2. Deixar de cobrar uma obrigação uma vez não significa abrir mão dela.
25.3. Você não pode passar este contrato para outra empresa sem o nosso acordo.
25.4. Se outra empresa assumir o CampoPet, avisamos com 30 dias de antecedência. Os seus direitos continuam os mesmos. Se não concordar, você pode cancelar e receber de volta o que não foi usado.
## 26. Lei e foro
26.1. Vale a lei brasileira.
26.2. Antes de ir à Justiça, procure a gente. A maioria dos problemas se resolve pelo contato.
26.3. O foro é o de {{foro}}. **Se a lei garantir a você o direito de usar o foro do seu domicílio, vale o do seu domicílio.**`;

export const DATA_ANNEX_TEXT = `# Anexo de Segurança e Proteção de Dados do CampoPet
Este anexo faz parte do contrato. Ele segue a Lei Geral de Proteção de Dados (Lei 13.709/2018, a LGPD).
## Em poucas palavras
- A loja decide sobre os dados dos clientes dela. Nós guardamos e processamos esses dados por ordem da loja.
- Nós decidimos só sobre os dados da sua conta, da cobrança e do aceite.
- Não vendemos dados e não usamos dados para anúncios.
- O certificado A1 fica guardado com criptografia.
- **Enquanto a conta está aberta, parte dos dados fica no navegador do aparelho. Ao sair da conta, a cópia é apagada e ficam só as vendas ainda não enviadas.**
- Se houver um incidente com dados da loja, avisamos o proprietário em até 2 dias úteis depois de confirmar.
## 1. Quem decide sobre cada dado
1.1. A loja é a controladora dos dados dos clientes, dos animais, das propriedades rurais, das receitas, dos fornecedores e das vendas dela. Controladora é quem decide para que o dado é usado.
1.2. O CampoPet é o operador desses dados. Operador é quem trata o dado por ordem de quem decide.
1.3. O CampoPet é o controlador dos dados de quem contrata, do acesso dos usuários, da cobrança do plano, do aceite deste contrato e de quem pede contato pelo site.
1.4. A SEFAZ, a Receita Federal e as prefeituras recebem os dados das notas porque a lei manda. Elas decidem sobre o que fazem com esses dados.
1.5. O Mercado Pago e as empresas de pagamento que a loja contrata tratam os dados do pagamento pelas regras delas.
## 2. Quais dados tratamos e para quê
2.1. Dados em que o CampoPet é controlador:
a) **Quem contrata:** nome, cargo, e-mail, telefone e dados da empresa. Usamos para fazer e cumprir o contrato, cobrar, emitir a nota do serviço e defender direitos. Base na LGPD: contrato, obrigação legal, defesa de direitos e interesse legítimo (art. 7º, II, V, VI e IX).
b) **Usuários do sistema:** nome, e-mail e código da conta do Google, função e loja. Usamos para dar acesso e separar o que cada um pode fazer. Base: contrato e interesse legítimo (art. 7º, V e IX).
c) **Registros de acesso:** data, hora e endereço IP. Guardamos porque o Marco Civil da Internet manda. Base: obrigação legal (art. 7º, II).
d) **Aceite do contrato:** nome, cargo, conta usada, data, hora, endereço IP com a porta, navegador e texto aceito. Usamos para provar a contratação. Base: defesa de direitos (art. 7º, VI).
e) **Cobrança:** plano, valor, situação, e-mail de quem paga e número do pagamento. Não recebemos o número do cartão. Base: contrato e obrigação legal (art. 7º, II e V).
f) **Pedido de contato pelo site:** nome, telefone e plano de interesse. Usamos para responder ao pedido. Base: pedido feito pela própria pessoa (art. 7º, V).
2.2. Dados em que a loja é controladora:
a) **Clientes da loja:** nome, CPF ou CNPJ, inscrição estadual, WhatsApp, e-mail, endereço, compras, limite e saldo de crédito, autorização para receber ofertas e observações.
b) **Animais:** nome, espécie, raça, peso, datas de vacina e vermífugo e observações.
c) **Propriedades rurais:** nome, cidade, referência, espécie e quantidade de animais.
d) **Receitas de produtos controlados:** nome e documento do comprador, nome e registro do profissional, número e datas da receita, produto, lote e quantidade.
e) **Notas fiscais e fornecedores:** os dados que a lei exige na nota.
f) **Certificado digital A1:** arquivo, senha, nome e CNPJ da empresa e dados do responsável que vêm dentro do certificado. Usamos só para assinar e enviar documentos da loja e para consultar notas emitidas contra o CNPJ dela.
g) **Histórico de ações:** quem fez, qual função tinha, o que mudou e quando.
h) **Avisos no aparelho:** o endereço técnico que o navegador cria para receber avisos, se o usuário ligar essa opção.
i) **Equipe e contador:** o e-mail de quem a loja convida e o nome e o CRC do contador que conferiu os impostos, quando a loja informar.
2.3. A loja define a base legal dos dados dela. Em geral, são o contrato de venda, a obrigação de emitir nota, a proteção do crédito e, para ofertas, a autorização do cliente.
2.4. Não pedimos dados de saúde de pessoas, religião, opinião política ou biometria. **Não escreva esse tipo de dado nos campos de observação.**
2.5. O sistema é feito para adultos que trabalham ou compram na loja. Ele não é voltado a menores de 18 anos.
## 3. Nossos compromissos com os dados da loja
3.1. Nós vamos:
a) usar os dados só para prestar o serviço contratado e seguir as ordens da loja;
b) avisar a loja se acharmos que uma ordem dela descumpre a lei;
c) manter sigilo e dar acesso só a quem precisa;
d) não vender os dados e não usar os dados para anúncios;
e) ajudar a loja a responder aos clientes dela e às autoridades;
f) manter registro do que fazemos com os dados;
g) escolher fornecedores que protejam os dados.
3.2. A loja vai:
a) cadastrar só os dados de que precisa;
b) informar os clientes dela sobre o uso dos dados;
c) pedir autorização antes de mandar ofertas;
d) dar a cada usuário só o acesso necessário;
e) responder aos pedidos dos clientes dela.
## 4. Quem do CampoPet pode ver os dados
4.1. Pelas telas do sistema, o administrador da plataforma vê o cadastro das empresas e das lojas, os convites, os perfis de usuários, o plano, o uso, as cobranças e a validade do certificado. Ele não opera o caixa, as vendas e os clientes das lojas assinantes.
4.2. Quem cuida da infraestrutura tem acesso técnico ao banco de dados. Usamos esse acesso só para manutenção, correção de falhas, suporte pedido pela loja ou ordem de autoridade.
4.3. Quem tem esses acessos tem dever de sigilo.
## 5. Com quem compartilhamos
5.1. Usamos estes fornecedores e serviços:
a) **Google (Firebase):** login e banco de dados. Recebe os dados da conta e os dados cadastrados no sistema.
b) **Hospedagem do servidor:** computador na nuvem que executa o CampoPet. O nome e o país são informados por {{prestador_contato}}.
c) **Mercado Pago:** pagamento do plano. Recebe o e-mail de quem paga, o valor e a descrição do pedido.
d) **SEFAZ, Receita Federal e sistema nacional da nota de serviço:** recebem as notas, as consultas e as respostas sobre compras.
e) **ViaCEP:** completa o endereço. Recebe o CEP digitado e, quando a busca sai do navegador, o endereço IP do aparelho.
f) **Serviços de aviso do navegador (Google, Mozilla, Apple e Microsoft):** entregam os avisos no aparelho. O conteúdo vai cifrado.
g) **Empresas de pagamento que a loja escolher:** recebem o valor e o número do pedido e, conforme a empresa e a forma de pagamento, o nome, o e-mail, o telefone e o CPF ou CNPJ de quem compra.
h) **Serviço de envio de e-mail, quando ligado:** recebe o nome, o telefone e o plano de interesse de quem pede contato pelo site.
5.2. Também entregamos dados quando a lei ou uma ordem de autoridade obrigar.
5.3. Antes de incluir outro fornecedor com acesso aos dados dos clientes da loja, avisamos com 15 dias de antecedência. Se a loja não concordar, pode cancelar e receber de volta o que não foi usado.
5.4. Hoje não usamos ferramentas de anúncio, de medição de audiência ou de inteligência artificial com os dados da loja.
## 6. Dados fora do Brasil
6.1. O Google, a hospedagem e os serviços de aviso podem guardar ou processar dados fora do Brasil, inclusive nos Estados Unidos.
6.2. A LGPD permite esse envio com garantias (art. 33). Usamos os contratos desses fornecedores, com as cláusulas aprovadas pela ANPD (Resolução CD/ANPD 19/2024) ou outra garantia aceita pela lei.
6.3. Você pode pedir a lista de países e as garantias por {{encarregado}}.
## 7. Medidas de segurança do sistema
7.1. Acesso:
a) o login é feito pela conta do Google, só com e-mail confirmado. O CampoPet não guarda a sua senha do Google;
b) cada usuário tem uma função, com permissões próprias;
c) os dados de uma loja são separados dos dados das outras lojas. A separação é conferida no servidor e no banco de dados;
d) o banco de dados nega tudo o que não estiver liberado de forma expressa;
e) uma loja suspensa perde o acesso na hora.
7.2. Certificado e chaves:
a) o certificado A1, a senha dele e as chaves das empresas de pagamento são guardados com criptografia AES de 256 bits. O navegador não consegue ler esses dados;
b) o sistema recusa certificado vencido ou de outra empresa;
c) o proprietário e o gerente podem enviar o certificado. Só o proprietário pode remover.
7.3. Registros:
a) o histórico de ações, os movimentos de estoque e os registros de produtos controlados não podem ser alterados nem apagados pelos usuários;
b) os registros técnicos do servidor escondem e-mail, telefone, CPF, CNPJ e chaves.
7.4. Pagamento do plano:
a) o número do cartão é digitado na página do Mercado Pago e não passa por nós;
b) antes de liberar o plano, conferimos a situação e o valor direto no Mercado Pago;
c) um aviso repetido não conta duas vezes.
7.5. Páginas públicas:
a) a loja virtual não mostra custo, margem, fornecedor nem dados de clientes;
b) limitamos consultas repetidas ao catálogo público e ao formulário de contato.
7.6. Ferramentas de privacidade para a loja:
a) baixar o cadastro de um cliente, com os animais e as propriedades, no botão "Exportar dados (LGPD)". As compras e as notas ficam nas telas de pedidos e de notas;
b) tornar anônimo o cadastro de um cliente. Isso apaga nome, CPF ou CNPJ, WhatsApp, e-mail, rua, número, bairro e CEP. **Cidade, estado, inscrição estadual, vendas, notas, animais e propriedades ligados ao cadastro continuam guardados. Apague à mão o que a lei não mandar guardar.**
7.7. Nenhuma medida elimina todo o risco. Ligue a verificação em duas etapas da sua conta do Google e mantenha os aparelhos atualizados.
## 8. Incidente de segurança
8.1. Incidente é o acesso, a perda, a mudança ou o vazamento de dados sem autorização.
8.2. Se um incidente atingir dados da loja, avisamos o proprietário em até 2 dias úteis depois de confirmar. Informamos o que aconteceu, quais dados e pessoas foram atingidos, os riscos, o que já fizemos e o que a loja deve fazer.
8.3. Quando houver risco ou dano relevante, a loja, como controladora, avisa a ANPD e as pessoas atingidas. O prazo geral é de 3 dias úteis (Resolução CD/ANPD 15/2024). Nós ajudamos com as informações.
8.4. Se o incidente atingir dados em que o CampoPet é controlador, nós fazemos esses avisos.
8.5. Guardamos o registro do incidente por pelo menos 5 anos.
8.6. Se suspeitar de um incidente, avise na hora por {{prestador_contato}}.
## 9. Direitos das pessoas
9.1. Toda pessoa pode pedir, sem custo: a confirmação de que tratamos os dados dela, o acesso, a correção, a exclusão do que for desnecessário, a cópia para levar a outro serviço, a lista de com quem compartilhamos e o fim da autorização que tiver dado. Também pode se opor a um uso que descumpra a lei.
9.2. O cliente de uma loja deve pedir à loja. Se o pedido chegar a nós, repassamos à loja em até 5 dias e avisamos a pessoa.
9.3. Quem tem conta no CampoPet, ou pediu contato pelo site, pode pedir a nós, por {{encarregado}}.
9.4. Respondemos de forma simples na hora, quando for possível. A resposta completa sai em até 15 dias.
9.5. Podemos pedir uma prova de identidade, para não entregar dados à pessoa errada.
9.6. Toda pessoa pode reclamar à ANPD, a Agência Nacional de Proteção de Dados.
## 10. Por quanto tempo guardamos
a) **Dados da loja (clientes, produtos, vendas, estoque e financeiro):** durante o contrato e por 90 dias depois do fim.
b) **Notas fiscais (XML):** pelo mesmo tempo. **O dever de guardar as notas pelo prazo da lei é da loja. Em regra, são pelo menos 5 anos. Baixe os arquivos antes do fim do contrato.**
c) **Certificado A1:** até a loja remover, ou até 30 dias depois do fim do contrato.
d) **Contrato, aceite e cobranças:** até 10 anos depois do fim do contrato, para defesa de direitos.
e) **Registros de acesso:** 6 meses, em sigilo, como manda o Marco Civil da Internet (Lei 12.965/2014, art. 15).
f) **Pedidos de contato pelo site:** até 12 meses.
g) **Avisos no aparelho:** até o usuário desligar.
Uma ordem de autoridade ou um processo em andamento pode exigir guarda por mais tempo.
## 11. Fim do contrato: cópia e exclusão
11.1. Por 90 dias depois do fim, a loja pode pedir uma cópia dos dados. Entregamos em até 15 dias, sem custo, em XML, CSV ou JSON.
11.2. **Depois dos 90 dias, avisamos por e-mail. Quinze dias depois do aviso, começamos a apagar os dados. A exclusão termina em até 60 dias.**
11.3. Só fica o que está na lista da cláusula 10 com prazo maior.
11.4. A loja pode pedir a exclusão antes, por escrito, pela conta do proprietário.
## 12. O que fica guardado no navegador
12.1. O CampoPet não usa cookies de anúncio. Para funcionar, ele guarda no navegador do aparelho:
a) a sua sessão de login;
b) preferências de tela;
c) uma cópia do que cada pessoa abre no sistema, para o caixa funcionar sem internet. Entram produtos, lotes, estoque, clientes, animais, pedidos, notas, caixa, financeiro e receitas de produtos controlados. Para quem administra, entram também a equipe e o histórico de ações;
d) as vendas que ainda não foram enviadas;
e) o carrinho da loja virtual;
f) arquivos do programa e imagens.
12.2. **O botão Sair apaga a cópia da letra "c". Fechar o navegador sem sair não apaga. Se você sair sem internet, com mudanças ainda não enviadas, a cópia pode continuar no aparelho até a próxima saída com internet. As vendas não enviadas ficam até o envio. Se o aparelho for compartilhado, vendido ou descartado, confira se as vendas foram enviadas e apague os dados do site nas configurações do navegador.**
12.3. O login do Google e a página do Mercado Pago podem usar cookies próprios, pelas regras deles.
## 13. Prestação de contas
13.1. A loja pode pedir informações para conferir se cumprimos este anexo. Respondemos em até 15 dias.
13.2. Se uma autoridade fiscalizar a loja, ajudamos com as informações que tivermos.
## 14. Contato e encarregado
Encarregado pelos dados pessoais: {{encarregado}}.
Prestador: {{prestador_nome}}, {{prestador_documento}}, {{prestador_endereco}}. Contato: {{prestador_contato}}.
## 15. Mudanças neste anexo
Valem as regras da cláusula 22 dos Termos de Uso. Mudança que amplie o uso de dados só vale com novo aceite.`;
