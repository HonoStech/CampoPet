# Fontes das regras fiscais

De onde vem cada tabela e regra que o CampoPet usa para emitir notas e lançar as compras. Pesquisa de 26 a 28/12/2026.
Quando uma regra mudar, é o arquivo da coluna "Onde está" que precisa ser atualizado.

## Tabelas

| O quê | Origem | Versão | Onde está |
|---|---|---|---|
| Municípios (5.571) e códigos de estado | IBGE, pela biblioteca `@brasil-fiscal/nfe` | 2.0.9 | `server/municipios.ts` |
| Endereços da SEFAZ por estado, modelo e ambiente, incluindo contingência | Portal Nacional da NF-e e SVRS, pela mesma biblioteca; conferidos com outras quatro bibliotecas abertas | 2.0.9 | `server/sefaz/sefazGateway.ts` |
| Esquemas XSD da NF-e, NFC-e, eventos, inutilização e distribuição | Portal Nacional da NF-e, pela mesma biblioteca | 4.00 | `server/sefaz/xmlSchema.ts` |
| Certificados dos servidores do governo | ITI (raízes da ICP-Brasil) e lista da Mozilla; conferidos por SHA-256 em duas cópias | dez/2026 | `server/sefaz/govServerCas.ts` |
| QR Code da NFC-e, versão 3 (sem CSC) | Manual do DANFE NFC-e e QR Code v6.1, Ato Técnico Conjunto 14/2026 | 6.1 | `server/sefaz/nfeXml.ts` |
| Endereços do QR Code do RN, de RR (produção) e do RJ (homologação), que a biblioteca traz antigos | Aviso da SEFAZ-RN de 18/05/2026 e tabela do ENCAT, vistos só por busca; conferidos com a java-nfe 4.3.4. Confirmar em `nfce.encat.org/desenvolvedor/qrcode` | 01/01/2027, por busca | `server/sefaz/nfeXml.ts` |
| Alíquotas de IBS e CBS por vigência | LC 214/2025, arts. 343 a 347; Resolução do Senado 61/2026; NT 2025.002 v1.61 | dez/2026 | `src/lib/ibsCbsRates.ts` |
| Início da cobrança de IBS e CBS em 01/03/2027 | [Comunicado conjunto RFB/CGIBS de 23/12/2026](https://cgibs.gov.br/comite-gestor-do-ibs-e-receita-federal-emitem-comunicado-conjunto-sobre-adiamento-da-reforma-tributaria) | 23/12/2026 | `src/lib/ibsCbsRates.ts` |
| IBS e CBS dentro da base do ICMS a partir da cobrança | Respostas à Consulta da SEFAZ-SP 32303/2025, 32931/2025 e [33083/2026](https://legislacao.fazenda.sp.gov.br/Paginas/RC33083_2026.aspx); Consulta PR 48/2026; Aviso SUREC-DF de 02/03/2026; Parecer Normativo ES 770/2026. Não há lei federal sobre o ponto: a loja com decisão judicial marca a exclusão na aba Impostos, com o número do processo | 29/12/2026, por busca | `src/lib/ibsCbsRates.ts`, `server/sefaz/nfeMapper.ts`, `server/taxSetup.ts` |
| Valor do produto sem IBS e CBS, e total da nota com eles (`vNFTot`) | [NT 2026.008](https://www.reformatributaria.com/wp-content/uploads/2026/12/NT_2026.008_v1.02_RTC_ValorLiquido.pdf) v1.02, lida só em resumo | 29/12/2026, por busca | `server/sefaz/nfeMapper.ts`, `server/sefaz/inboundXml.ts` |
| IBS e CBS no Simples Nacional, com IBS já em 2027 e 2028 | NT 2026.005 v1.01 e LC 214/2025, Anexo XVIII | 1.01 | `server/sefaz/nfeMapper.ts` |
| Classificação de IBS/CBS (`cClassTrib`) e reduções | Informe Técnico 2025.002 v1.80 | 1.80 | `src/lib/ibsCbsRates.ts` |
| ICMS entre estados | Resoluções do Senado 22/1989 e 13/2012 | em vigor | `src/lib/ufFiscalRules.ts` |
| Serviços de pet shop e clínica | [Lista da LC 116/2003](https://www2.camara.leg.br/legin/fed/leicom/2003/leicomplementar-116-31-julho-2003-492028-normaatualizada-pl.html) e códigos de tributação nacional da NFS-e | dez/2026 | `src/lib/petServices.ts` |
| ISS e adesão de cada município à NFS-e nacional | Consulta ao vivo ao sistema nacional, guardada por um dia | na hora | `server/nfse.ts` |
| Prazos da ciência (10 dias) e da confirmação ou recusa da compra (90 dias), contados da autorização | [Ato Conjunto RFB/CGIBS 12/2026](https://cgibs.gov.br), art. 12, II; NT 2020.001 v1.60 e Ajuste SINIEF 14/2026, lidos só em resumo | dez/2026 | `server/sefaz/inboundXml.ts` |
| Busca das notas contra o CNPJ: espera de uma hora quando não há novidade | NT 2014.002 e MOC 7.0 | dez/2026 | `server/sefaz/sefazGateway.ts` |
| Orientação para cada rejeição da SEFAZ | Notas técnicas da NF-e | dez/2026 | `server/sefaz/rejections.ts` |
| Códigos que o MEI pode usar: CSOSN 102 e 300 na NFC-e | NT 2024.001 | em vigor | `src/lib/itemTaxes.ts` |
| Responsável técnico e código do estado (CSRT) | NT 2018.005; obrigatório no Paraná desde 01/04/2026, só na NF-e | em vigor | `server/sefaz/nfeXml.ts` |

## Impostos por item

O proprietário confirma uma tabela por categoria de produto, e ela preenche CST ou CSOSN, CFOP, CEST, PIS/COFINS e a classificação do IBS e da CBS de cada item. A sugestão da tela vem destas fontes. Quem valida o enquadramento é o contador da loja, e a tabela confirmada fica guardada com nome, data e versão.

| O quê | Origem | Versão | Onde está |
|---|---|---|---|
| PIS e COFINS monofásicos: medicamento, humano ou veterinário, conforme o NCM. Ração (2309) não está na lista | [Lei 10.147/2000](https://www.planalto.gov.br/ccivil_03/leis/l10147.htm) e [Solução de Consulta Cosit 594/2017](https://normas.receita.fazenda.gov.br/sijut2consulta/anexoOutros.action?idArquivoBinario=46764) | em vigor | `src/lib/itemTaxes.ts` |
| Xampu e higiene de animal: tributados, mesmo com NCM da lista da Lei 10.147/2000, que vale para uso humano | Receita Federal, [Solução de Consulta Cosit 113/2019](https://www.legisweb.com.br/legislacao/?id=376183) (creme dental) e Disit/SRRF01 1004/2022 (xampu), lidas só na ementa | 01/01/2027, por busca | `src/lib/itemTaxes.ts` |
| Vacina veterinária: alíquota zero, e não monofásica. A lei cita o código 3002.30, que virou 3002.42 na NCM de 2022 | [Lei 10.925/2004, art. 1º, VII](https://www.planalto.gov.br/ccivil_03/_ato2004-2006/2004/lei/l10.925.htm); a correspondência dos códigos foi vista só por busca | 01/01/2027 | `src/lib/itemTaxes.ts` |
| PIS e COFINS com alíquota zero: adubo, defensivo, semente, vacina veterinária, pinto de um dia e alguns grãos | [Lei 10.925/2004, art. 1º](https://www.planalto.gov.br/ccivil_03/_ato2004-2006/2004/lei/l10.925.htm) e [Decreto 5.630/2005](https://www.planalto.gov.br/ccivil_03/_ato2004-2006/2005/decreto/d5630.htm) | em vigor | `src/lib/itemTaxes.ts` |
| Redução de benefícios desde 01/04/2026: no regime regular, o que era alíquota zero paga 10% do PIS e da COFINS | [LC 224/2025](https://www.planalto.gov.br/ccivil_03/leis/lcp/lcp224.htm); Nota Técnica EFD-Contribuições 12/2026, [lida em resumo](https://inventti.com.br/lc-224-2025-rfb-publica-nota-tecnica-12-2026-como-operacionalizar-a-reducao-de-beneficios-na-efd-contribuicoes/) | em vigor | `server/sefaz/nfeMapper.ts` |
| Insumo agropecuário, higiene e limpeza com 60% a menos de IBS e CBS | [LC 214/2025](https://www.planalto.gov.br/ccivil_03/leis/lcp/lcp214.htm), arts. 136 a 138 e Anexos VIII e IX | com a LC 227/2026 | `src/lib/itemTaxes.ts`, `src/lib/ibsCbsRates.ts` |
| CEST de cada NCM do ramo | Convênio ICMS 142/2018, conferido com a biblioteca `icms-st` | 17/12/2026 | `src/lib/itemTaxes.ts` |
| Alíquota interna geral do ICMS em cada estado, só como dica | Lei de cada estado, citada ao lado da alíquota | 17/12/2026 | `src/lib/itemTaxes.ts` |
| ICMS-ST já pago pelo fornecedor | A própria nota de compra: imposto destacado, ou CST 60 e CSOSN 500 de fornecedor do mesmo estado | por item | `src/lib/purchaseItem.ts` |

A ração de cão e gato está na substituição tributária de parte dos estados ([Protocolo ICMS 26/2004](https://www.confaz.fazenda.gov.br/legislacao/protocolos/2004/pt026_04)), e São Paulo a tirou em 08/2026. Por isso o sistema não presume o ICMS-ST pelo NCM: usa o que a nota do fornecedor prova ou o que a loja confirma.

## Notas de compra

| O quê | Origem | Onde está |
|---|---|---|
| O que entra no custo da mercadoria: frete, seguro, IPI e ICMS-ST | [Regulamento do Imposto de Renda](https://www.planalto.gov.br/ccivil_03/_ato2015-2018/2018/decreto/d9580.htm), art. 301 | `src/lib/purchaseItem.ts` |
| Loja do Simples não toma crédito, então o imposto fica no custo | [LC 123/2006](https://www.planalto.gov.br/ccivil_03/leis/lcp/lcp123.htm), art. 23 | `src/lib/purchaseItem.ts` |
| Crédito do ICMS e do PIS/COFINS no regime regular | [LC 87/1996](https://www.planalto.gov.br/ccivil_03/leis/lcp/lcp87.htm), art. 20; Lei 10.637/2002, art. 3º | `src/lib/purchaseItem.ts` |
| Unidades dentro da caixa (`cEANTrib`, `uTrib` e `qTrib`) | Ajuste SINIEF 15/2017, [lido em resumo](https://portalspedbrasil.com.br/?p=7874) | `src/lib/purchaseItem.ts` |

## Programas de terceiros

Todos permitem uso comercial.

| Pacote | Versão | Licença | Para quê |
|---|---|---|---|
| [`@brasil-fiscal/core`](https://github.com/brasil-fiscal/core) | 1.9.0 | MIT | Assinatura digital |
| [`@brasil-fiscal/nfe`](https://github.com/brasil-fiscal/nfe) | 2.0.9 | MIT | XML, eventos e endereços da NF-e e da NFC-e |
| [`@brasil-fiscal/nfse`](https://github.com/brasil-fiscal/nfse) | 1.4.0 | MIT | NFS-e nacional |
| `node-forge` | 1.4.5 | BSD-3-Clause | Leitura do certificado A1 |
| `xmllint-wasm` | 5.3.0 | MIT | Conferência pelos esquemas oficiais |
| `pdfkit`, `qrcode` | 0.21.0, 1.5.4 | MIT | PDF da nota e QR Code |
| [`web-push`](https://github.com/web-push-libs/web-push) | 4.0.0 | MPL-2.0 | Notificação no aparelho |

As versões são fixas de propósito: uma atualização muda o que é enviado ao governo e precisa passar de novo pelos testes e pela homologação.

Consultadas só para comparação, sem copiar código: sped-nfe, node-sped-nfe, sinete, nfewizard, fiscal-nfe-nfse, open-nfse, ACBr, `nfse-nacional/nfse-php`, `@sinete/ibs-cbs-dados` 2026.12.1 (calculadora da Receita Federal), `icms-st` 2026.1217.1 (Convênio ICMS 142/2018 e protocolos) e `@br-validators/core` 1.10.0-data.46.

## O que o sistema não faz

- Valor final do produto, o preço de gôndola com IBS e CBS (`vUnComFinal` e `vProdFinal`): criado pela NT 2026.012, de 23/12/2026, com produção em 15/03/2027 e uso obrigatório em 05/04/2027 ([resumo](https://spedy.com.br/blog/valor-liquido-do-produto-na-nf-e)). O governo ainda não publicou o esquema do XML. **Precisa entrar no sistema antes de 05/04/2027.**
- ICMS-ST calculado na venda e DIFAL do regime regular: a nota é recusada com a explicação, em vez de sair errada. Vale também para produto com ICMS-ST pago no estado da loja e vendido para outro estado.
- Devolução ao fornecedor de compra com ICMS-ST, IPI ou ICMS adiado, e devolução de venda feita em outro regime: recusadas com a explicação.
- IBS e CBS adiados do insumo agropecuário vendido a quem tem inscrição estadual (LC 214/2025, art. 138, § 2º), a partir de 01/03/2027: a nota é recusada com a explicação.
- Simples acima do sublimite estadual (CRT 2).
- NFS-e de município que só aceita o sistema da própria prefeitura, quando a loja é do regime regular.
- NFS-e do Simples a partir de 01/03/2027: o leiaute oficial de 08/12/2026 (versão 1.02) ainda não tem os campos de IBS e CBS do Simples. Até o governo publicá-los, a loja emite pelo portal nfse.gov.br.
- CT-e e NFS-e recebidos: só as NF-e contra o CNPJ da loja são captadas.
- Trocar mais de uma vez a resposta sobre uma compra (confirmar, recusar e confirmar de novo).
- SPED, eSocial, SNGPC e outras obrigações que não são nota fiscal.
