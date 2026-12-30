# CampoPet: revisão, concorrentes e roteiros de marketing

Data: 30/12/2026. **Documento interno.** As partes 3 a 9 têm textos prontos para o público; a parte 2 (concorrentes) não deve ser publicada.

**Como foi feito**
- O sistema foi conferido lendo o código e os textos do repositório. Nenhuma tela foi aberta e nenhum teste foi rodado para este documento.
- Os sites dos concorrentes estavam bloqueados neste ambiente. Preços e recursos vêm de **resumos de busca** dessas páginas, consultados em 30/12/2026. Abra o link e confirme antes de usar um número numa conversa de venda.
- "Não encontrado" quer dizer que a busca não mostrou. Não quer dizer que o concorrente não tem.

**Índice:** 1. O que o sistema faz · 2. Concorrentes · 3. Posicionamento · 4. Seis vídeos · 5. Demonstração de 10 minutos · 6. WhatsApp · 7. Contador parceiro · 8. Objeções · 9. Calendário e medição · 10. Melhorias · 11. Antes de publicar · 12. Fontes

---

## Resumo

1. O CampoPet já cobre bem o balcão da agropecuária: granel, lote e validade, fiado, venda sem internet, loja on-line e notas.
2. **Granel, validade e fiado não são exclusivos.** GestãoClick, GranMoney, WinPro e Empresarius anunciam o mesmo. Não diga "o único".
3. O que mais ajuda a diferenciar é o conjunto: venda sem internet já no plano de entrada, loja on-line com pedido, acesso por cargo e dados do cliente escondidos na tela.
4. O Essential (R$ 144,40, 5 pessoas, 500 notas) tem preço bom perto de quem oferece 5 pessoas. Já o Starter com o adicional fiscal custa R$ 166,30, **mais que o Essential**. Quem precisa de nota deve ir direto para o Essential.
5. Para pet shop que vive de banho e tosa falta agenda. O melhor público agora é a **agropecuária e o pet shop que vende ração e produto**.
6. **Nenhuma nota foi autorizada de verdade na SEFAZ até agora**, segundo `docs/fiscal-homologacao.md`. Segure as peças sobre nota fiscal até a primeira autorização.

---

## 1. O que o sistema faz hoje

### Por área

| Área | O que faz | Limite que o vendedor precisa saber |
|---|---|---|
| Balcão (PDV) | Venda por atalho de teclado ou código de barras; desconto de até 30%; dinheiro com troco, Pix, débito, crédito e fiado; abertura, sangria, suprimento e fechamento com valor contado e esperado | A venda no cartão é registrada; não há integração com maquininha |
| Sem internet | A venda fica guardada no aparelho e é enviada quando a conexão volta | O caixa precisa estar aberto antes. Sem internet não gera QR do Pix nem emite nota |
| Granel | "Abrir saco" passa o saldo para quilos, pelo lote que vence primeiro; venda por peso | Peso digitado em todos os planos. Balança ligada ao computador e etiqueta EAN-13 só no Essential e no Pro. O granel não guarda o lote de origem |
| Lotes e validade | Aviso de vencidos e de até 30 dias; lote vencido não sai pelo caixa; botão "Baixar vencido" | Depende de a loja cadastrar o lote e a validade |
| Compras | Lê o XML da nota do fornecedor; sugestão de compra pelo estoque mínimo | Buscar as notas sozinho exige Essential, Pro ou adicional fiscal |
| Fiado | Conta por cliente, limite de fiado e baixa com a forma de pagamento | **Não tem baixa parcial** nem carnê. Limite zero significa sem limite |
| Clientes e animais | Pessoa física, produtor rural e empresa; animais com próxima vacina; propriedades rurais | Não é prontuário veterinário |
| Controlados | Guarda receita, profissional e lote; exporta planilha | Não envia nada ao MAPA e não emite receituário agronômico |
| Notas fiscais | NFC-e, NF-e e NFS-e; cancelamento, carta de correção e devolução; notas de compra; XML do mês em ZIP | Exige certificado A1 e SEFAZ no ar. Vários casos ficam fora (ver objeção 5). Ainda sem autorização real |
| Financeiro | Contas a pagar e a receber (Essential e Pro) | Sem conciliação bancária e sem relatório de vendas por período |
| Loja on-line | Link próprio, compra por embalagem ou por quilo, retirada ou entrega, Pix e cartão pelo provedor da loja | O cliente entra com a conta Google para fechar o pedido. Controlado não é vendido on-line. A compra recorrente não cobra nem cria pedido sozinha |
| Várias lojas | Até 10 no Pro, com transferência de saldo; loja extra por adicional | |

### Novidades que já podem ser contadas

- **Acesso por cargo.** Dono: tudo. Gerente: vendas, notas, preços, clientes, financeiro e equipe. Caixa: balcão, pedidos, nota da venda, consulta de estoque e fiado. Estoque: saldos, validades e notas de compra. Os cargos são fixos: não dá para montar permissão por pessoa.
- **Dados do cliente escondidos.** "Maria da Silva" aparece como "M•••• S••••". Só dono e gerente têm o botão **"Mostrar dados"**, e a tela volta a esconder sozinha depois de 5 minutos.
- **Fiado do caixa só para dar baixa.** O caixa procura a conta e dá baixa. Não vê o restante do financeiro.

### Planos

| | Starter | Essential | Pro |
|---|---|---|---|
| Mensal | R$ 76,40 | R$ 144,40 | R$ 254,90 |
| Anual | R$ 763,20 (R$ 63,60/mês) | R$ 1.426,80 (R$ 118,90/mês) | R$ 2.548,80 (R$ 212,40/mês) |
| Caixas / pessoas / lojas | 1 / 2 / 1 | 3 / 5 / 1 | sem limite* / sem limite* / 10 |
| Notas por mês | 0 (150 com adicional) | 500 | 1.500 |

\* Teto técnico de 500. Adicionais: fiscal R$ 89,90 (só Starter), caixa extra R$ 49,90 (Starter e Essential), loja extra R$ 49,90. Teste de 20 dias, sem cartão, uma vez por empresa, liberado depois do contato pelo formulário.

---

## 2. Concorrentes (uso interno)

Preços por mês, consultados em 30/12/2026. O número entre colchetes leva à fonte, na parte 12.

### Sistemas para pet shop

| Sistema | Público | Preço público | Tem e o CampoPet não | O CampoPet tem e ele não (só com fonte) |
|---|---|---|---|---|
| **SimplesVet** | Pet shop, banho e tosa, clínica | Pet Shop Básico R$ 157 (3 pessoas, 80 notas); Avançado R$ 220 (5 pessoas); Clínica a partir de R$ 359 [1][2] | Agenda, pacotes, mensagem automática por WhatsApp (R$ 0,50 por envio), comissões no Avançado [3] | O site se descreve como 100% on-line [4]; nenhum modo sem internet foi encontrado. Balança e granel no plano pet shop: não encontrado |
| **Vetus (Petlove)** | Pet shop, clínica, hospital | R$ 229,89, R$ 252,89 e R$ 287,39, até 2 pessoas; pacote fiscal + R$ 149,90; mais uma filial + R$ 129,90; 20% de desconto no anual [5]. Compra pela Petlove em 2020 [6] | Agenda de serviços, histórico clínico [5][6] | Notas dentro da mensalidade no Essential; no Vetus o pacote fiscal é à parte [5] |
| **Vetwork** | Clínica e pet shop | R$ 119,90 (1 pessoa), R$ 179,90 (3), R$ 259,90 (5, com 100 NFC-e), R$ 399,90 (20) [7] | Agenda, pacotes de banho, comissões, lembrete por WhatsApp, integração com maquininha (adicional) [7] | 500 notas por mês no Essential, contra 100 no plano de 5 pessoas [7]. Sem internet: não encontrado |

### Sistemas para agropecuária e casa de ração (os mais parecidos)

| Sistema | Público | Preço público | Tem e o CampoPet não | O CampoPet tem e ele não (só com fonte) |
|---|---|---|---|---|
| **GestãoClick** | Pequena empresa; tem página para loja de rações | Anual: R$ 119 (1 pessoa), R$ 199 (3), R$ 289 (5), R$ 379 (7) [8]. Mensal atual: não encontrado | Não encontrado | Pouca diferença de função: anuncia granel, balança, lote, validade, limite de crédito e até 7 dias sem internet [9]. A nota só entra a partir do Prata [8] |
| **GranMoney** | Pequeno comércio; tem página para pet shop com granel e fiado | PDV R$ 100; com estoque e financeiro R$ 120; completo com NF-e R$ 150; caixa extra R$ 30 [10] | Agenda de banho e tosa (sem ficha do animal), iFood [10] | Ficha do animal [10]; a NFS-e deles é cobrada à parte [10] |
| **WinPro** | Varejo; tem página para agropecuária | Start R$ 100 (2 pessoas, com NF-e e NFC-e), Agile R$ 150 (3), Essencial R$ 200 (5) [11] | Tabela de preço por cliente, centros de custo [11] | Sem internet: não encontrado |
| **Empresarius** | Varejo; tem página para agropecuária e pet shop | Básico R$ 99 no anual ou R$ 179 no mensal; Iniciante a partir de R$ 59 [12]. As páginas divergem | Carnê impresso [12] | Não encontrado |
| **AgroPet ERP** | Agropecuária e pet shop | R$ 99,90 (2 pessoas, 500 notas, 1.000 produtos), R$ 179,90 e R$ 349,90 [13] | Banho e tosa com NFS-e [13]; o CampoPet também emite NFS-e, mas não tem agenda | Granel e fiado: não encontrados na página deles |
| **Agrotis** | Revenda e distribuidora de insumos | Não encontrado | Receituário agronômico, contratos de troca (barter), SPED [14] | Não comparável: é para operação maior |
| **Siagri (Aliare)** | Distribuidor de insumos e loja agropecuária | Não encontrado | Ligação com receituário agronômico digital [15] | Não encontrado |

### Sistemas para qualquer comércio

| Sistema | Público | Preço público | Tem e o CampoPet não | O CampoPet tem e ele não (só com fonte) |
|---|---|---|---|---|
| **Bling** | Pequena empresa e venda em marketplace | Cobalto R$ 60; Titânio R$ 120, R$ 200 ou R$ 450 conforme os pedidos; Diamante R$ 650 [16][17] | Integração com marketplaces | Venda sem internet: o Bling informa que não tem módulo offline [16] |
| **Olist ERP (Tiny)** | Loja virtual e pequena empresa | Avance R$ 66, Construa R$ 177 (anual R$ 55 e R$ 143) [18]; plano só de PDV R$ 45, com 100 notas [19] | Mais de 40 marketplaces, maquininha [18][19] | Venda sem internet: o PDV opera só on-line [20] |
| **Nex** | Pequeno comércio | Pocket R$ 39, Pro R$ 89, Premium R$ 119, Fiscal R$ 169 [21]. Outra página traz valores maiores [22] | Aplicativo para celular, plano mais barato | Pouca diferença: tem fiado, balança e uso sem internet [21] |
| **MarketUP** | Pequeno comércio | ERP grátis; PDV grátis por 1 ano, depois cerca de R$ 1 por dia [23]. Planos maiores: valores divergentes | Plano grátis | Não encontrado |
| **SIGE Cloud** | Pequena e média empresa | A partir de R$ 236 [24] | Mais módulos de gestão, como projetos [25] | Preço de entrada menor. Também vende sem internet [26] |
| **Hiper** | Pequeno varejo, inclusive agropecuária | Não publicado [27] | Mais de 60 relatórios [27] | Preço aberto no site. O Hiper também vende sem internet, por até 7 dias [27] |
| **Conta Azul** | Pequena empresa e contador | Anual: R$ 179,90 (1 pessoa), R$ 349,90 (2), R$ 439,90 (5), R$ 799,90 (15) [28]. PDV: a ajuda fala em + R$ 80, a página de planos diz incluso [28][29] | Financeiro mais completo e ambiente para o contador | Lote, validade, balança e uso sem internet: não encontrados |
| **vhsys** | Pequena empresa; tem página para pet shop | PDV R$ 129,90; Completo R$ 359 [30]. As páginas divergem | Integração contábil [30]. Também anuncia lote e validade [31] | Contrato mensal sem fidelidade; lá há um "Plano Fidelidade" de 24 meses [32] |

### O que isso quer dizer

**Comparação para uma loja com 5 pessoas e nota fiscal**

| Sistema | Por mês | Base |
|---|---|---|
| CampoPet Essential | R$ 144,40 (R$ 118,90 no anual) | 500 notas |
| WinPro Essencial | R$ 200 | mensal |
| SimplesVet Pet Shop Avançado | R$ 220 | NFC-e e NFS-e sem limite |
| Vetwork Profissional | R$ 259,90 | 100 NFC-e |
| GestãoClick Ouro | R$ 289 | no anual |
| Conta Azul Avançado | R$ 439,90 | no anual |

**Onde perdemos em preço:** loja de 1 ou 2 pessoas que precisa de nota. Bling (R$ 60), AgroPet ERP (R$ 99,90) e WinPro (R$ 100) anunciam nota incluída. O CampoPet cobra R$ 144,40 no Essential.

**Onde perdemos em função:** agenda de banho e tosa, comissão, mensagem automática, carnê, maquininha integrada, marketplace e receituário agronômico.

**Onde temos o que mostrar:** venda sem internet já no plano de R$ 76,40, loja on-line com venda por quilo, acesso por cargo com dados escondidos e demonstração aberta sem cadastro. Não encontramos os dados escondidos anunciados pelos outros, mas a pesquisa não procurou esse ponto em cada um. **Não anuncie como exclusivo.**

---

## 3. Posicionamento e mensagens

**Frase:** *CampoPet é o sistema de balcão, estoque e fiado feito para agropecuária e pet shop: vende por quilo, avisa do que vai vencer e continua vendendo quando a internet cai.*

### Dono da agropecuária
1. **"Abriu o saco, o estoque acompanha."** O saldo sai do saco fechado e vai para o quilo.
2. **"O fiado sai do caderno."** Cada cliente com sua conta, seu limite e a baixa registrada.
3. **"Caiu a internet, a venda continua."** A venda fica guardada no aparelho e é enviada depois.

### Dono do pet shop
1. **"Veja o que vai vencer antes de virar prejuízo."** Vencidos e próximos 30 dias no Painel Inicial.
2. **"Sua loja num link."** O cliente escolhe a ração, por saco ou por quilo, e pede para retirar ou receber.
3. **"Cada pessoa vê só o que precisa."** O caixa vende sem ver o telefone e o CPF completos do cliente.

Não prometa agenda de banho e tosa, comissão ou lembrete automático: não existem.

### Contador que indica
1. **"Os XML do mês num arquivo só."** O cliente baixa o ZIP na tela Fiscal e manda para você.
2. **"A tabela de impostos passa por você."** A loja confirma a tabela uma vez, com a sua orientação, e os produtos seguem a tabela.
3. **"O que fica de fora está escrito."** O contrato lista os casos fiscais que o sistema não calcula, como ICMS-ST.

Use as três com contadores só **depois** da primeira nota autorizada.

---

## 4. Seis vídeos curtos (30 a 45 segundos)

**Regras de gravação:** celular na vertical, legenda sempre, tela com zoom. Use loja de demonstração e nomes inventados. Nunca mostre cliente, CPF, telefone ou certificado de verdade. No fim de todos: logo, link da página de planos e "Teste de 20 dias, sem cartão. Peça pelo formulário."

### Vídeo 1. O saco que virou quilo (agropecuária)
**Dor:** o saco foi aberto e ninguém sabe quanto sobrou. **Telas:** Estoque & Lotes, aba Saldos & Granel; PDV Balcão. **Plano:** todos (peso digitado).

| Tempo | Cena | Fala | Texto na tela |
|---|---|---|---|
| 0–6 s | Saco de ração aberto com concha | "Você abriu esse saco na segunda. Quanto ainda tem aí?" | Quanto sobrou no saco? |
| 6–18 s | Tela: clicar em "Abrir saco" | "No CampoPet, você avisa que abriu o saco e o saldo passa para quilo." | Saco fechado → granel em kg |
| 18–30 s | Balcão: digitar o peso, valor aparece | "Na venda, você põe o peso e o sistema calcula o valor e tira do estoque." | Digite o peso. O valor sai na hora. |
| 30–38 s | Tela: saldo atualizado | "No fim do dia, o saldo está na tela." | Estoque em kg |
| 38–43 s | Logo | "Teste grátis por 20 dias, sem cartão." | Peça pelo link |

### Vídeo 2. Vence quando? (pet shop e agropecuária)
**Dor:** produto vencido achado na prateleira. **Telas:** Painel Inicial; Estoque & Lotes, aba Lotes e Validade. **Plano:** todos.

| Tempo | Cena | Fala | Texto na tela |
|---|---|---|---|
| 0–6 s | Mão no fundo da prateleira, produto empoeirado | "Achou vencido no fundo da prateleira? Esse dinheiro já foi." | Venceu. E agora? |
| 6–18 s | Tela: Painel Inicial com lotes | "O painel mostra o que venceu e o que vence nos próximos 30 dias." | Vence em até 30 dias |
| 18–28 s | Tela: lista de lotes | "Dá tempo de pôr na frente, fazer promoção ou falar com o fornecedor." | Primeiro o que vence antes |
| 28–36 s | Tela: aviso no caixa | "E o lote que já venceu não sai pelo caixa." | Lote vencido: venda bloqueada |
| 36–41 s | Logo | "Cadastre a validade e deixe o aviso com o CampoPet." | 20 dias grátis |

### Vídeo 3. O caderno do fiado (agropecuária)
**Dor:** conta anotada em caderno, com página perdida e discussão. **Telas:** Clientes (limite); Fiado em aberto. **Plano:** todos.

| Tempo | Cena | Fala | Texto na tela |
|---|---|---|---|
| 0–7 s | Caderno riscado sendo folheado | "Cadê a conta do seu João? Era nesta página ou na outra?" | O caderno some. A conta, não. |
| 7–18 s | Tela: "Fiado em aberto", procurar | "No CampoPet, o caixa procura pelo nome, CPF ou telefone." | Procure pelo nome |
| 18–30 s | Tela: "Dar baixa", escolher Pix | "O cliente pagou? Dar baixa, escolher se foi dinheiro ou Pix, pronto." | Dar baixa |
| 30–38 s | Tela: limite no cadastro | "Você define o limite de cada um. Passou do limite, o caixa não vende fiado." | Limite por cliente |
| 38–43 s | Logo | "Aposente o caderno." | 20 dias grátis |

Não diga "em um clique" nem mostre pagamento de parte da conta: a baixa é da conta inteira.

### Vídeo 4. Caiu a internet (agropecuária do interior)
**Dor:** fila parada sem conexão. **Tela:** PDV Balcão. **Plano:** todos. Grave com o caixa já aberto e venda em dinheiro.

| Tempo | Cena | Fala | Texto na tela |
|---|---|---|---|
| 0–6 s | Roteador com luz vermelha, fila | "Caiu a internet. E tem fila." | Sem internet |
| 6–18 s | Tela: venda em dinheiro concluída | "Com o caixa aberto, você continua vendendo." | A venda continua |
| 18–28 s | Tela: aviso "a venda ficou guardada neste aparelho" | "A venda fica guardada no aparelho." | Guardada no aparelho |
| 28–36 s | Luz volta, fila enviada | "Voltou a conexão, ela é enviada." | Enviada depois |
| 36–43 s | Logo | "Pix com QR e nota fiscal esperam a internet. A venda no dinheiro, não." | Pix QR e nota precisam de internet |

### Vídeo 5. Quem vê o quê (dono com equipe)
**Dor:** funcionário novo com acesso a tudo. **Telas:** Equipe; Clientes com "Mostrar dados"; Fiado em aberto do caixa. **Plano:** todos (2 pessoas no Starter, 5 no Essential).

| Tempo | Cena | Fala | Texto na tela |
|---|---|---|---|
| 0–7 s | Funcionário novo no balcão | "Primeiro dia dele no caixa. Ele precisa ver o telefone de todos os seus clientes?" | Quem vê os dados da sua loja? |
| 7–18 s | Tela: escolher cargo | "No CampoPet cada pessoa entra com um cargo: gerente, caixa ou estoque." | Gerente · Caixa · Estoque |
| 18–28 s | Tela: "M•••• S••••" | "O nome, o CPF e o telefone ficam escondidos." | Dados escondidos |
| 28–37 s | Tela: botão "Mostrar dados" | "Só dono e gerente mostram. E depois de 5 minutos a tela esconde de novo." | Volta a esconder em 5 min |
| 37–43 s | Logo | "Cada um com o que precisa para trabalhar." | 20 dias grátis |

Não diga "adequado à LGPD" nem "100% seguro". O recurso ajuda, mas não resolve a lei sozinho.

### Vídeo 6. Sua loja no link (pet shop)
**Dor:** responder "tem? quanto custa?" o dia todo no WhatsApp. **Telas:** Painel Inicial (link da loja, botão WhatsApp); loja on-line; Pedidos. **Plano:** todos.

| Tempo | Cena | Fala | Texto na tela |
|---|---|---|---|
| 0–7 s | Celular cheio de mensagens "tem?" | "Tem a ração tal? Quanto custa? Quantas vezes você respondeu isso hoje?" | "Tem? Quanto custa?" |
| 7–16 s | Tela: link da loja, compartilhar | "Mande o link da sua loja." | Um link com seus produtos |
| 16–28 s | Celular do cliente: escolhe por kg | "O cliente vê o preço, escolhe por embalagem ou por quilo e faz o pedido." | Por embalagem ou por kg |
| 28–36 s | Tela: Pedidos | "O pedido chega no sistema, para retirar ou entregar." | Pedido na tela |
| 36–42 s | Logo | "Abra a vitrine de demonstração, sem cadastro." | Teste sem cadastro |

Texto do post: "Para fechar o pedido, o cliente entra com a conta Google."

---

## 5. Demonstração de 10 minutos

**Antes:** loja de demonstração com 3 produtos (um em saco, um com validade próxima, um vencido), 1 cliente inventado com fiado em aberto e caixa aberto. Pergunte antes: "Quantas pessoas trabalham aí? Precisa emitir nota? Vende por quilo? Vende fiado?"

| Minuto | Tela | O que mostrar | O que dizer |
|---|---|---|---|
| 0:00–1:00 | Nenhuma | Ouvir | "O que mais toma seu tempo hoje: balcão, estoque ou fiado?" Comece a tela por essa dor e siga a ordem abaixo |
| 1:00–2:00 | **Painel Inicial** | Vencendo, abaixo do mínimo, fiado em aberto, link da loja | "É a primeira tela do dia. Mostra o que pede atenção." |
| 2:00–4:00 | **PDV Balcão** | Código de barras, peso por quilo, desconto, dinheiro com troco; depois o fechamento | "Sangria e fechamento comparam o contado com o esperado." |
| 4:00–4:30 | **Pedidos** e link da loja | Um pedido da loja on-line | "O cliente pede pelo link. Você separa aqui." |
| 4:30–5:15 | **Clientes & Animais** | Nome escondido, "Mostrar dados", limite de fiado | "O caixa não vê isto aberto." |
| 5:15–6:45 | **Estoque & Lotes** | "Abrir saco", lote perto de vencer, Importar XML | "A nota do fornecedor vira entrada no estoque." |
| 6:45–7:45 | **Fiscal** | Passo a passo do que falta, tabela de impostos, ZIP do mês | "Precisa do certificado A1 e da orientação do seu contador." Diga em que ponto estão os testes com a SEFAZ |
| 7:45–8:30 | **Caderneta & Financeiro** | Dar baixa, contas a pagar | "O caixa só vê a parte da baixa." |
| 8:30–9:00 | **Configurações**, equipe | Cargos | "Você escolhe o cargo; as telas mudam." |
| 9:00–10:00 | **Página de planos** | Um plano só | Regra abaixo e próximo passo com data |

**Qual plano indicar**
- Não emite nota, 1 caixa, até 2 pessoas: Starter.
- Emite nota ou usa balança: Essential. **Não ofereça Starter com adicional fiscal**: custa R$ 21,90 a mais por mês, com menos pessoas e menos notas.
- Mais de uma loja ou mais de 5 pessoas: Pro.

**Fechamento:** "Posso liberar o teste de 20 dias hoje. Quem vai usar o balcão e em que dia você quer começar?"

**Não mostrar nem prometer:** agenda, comissão, relatório de vendas por período, baixa parcial, cobrança automática por WhatsApp, envio ao MAPA, importação de cadastro de outro sistema.

---

## 6. Sequência de WhatsApp para quem pediu contato

O site diz: "Usamos seus dados só para responder a este contato." Então a primeira mensagem responde ao pedido e **pergunta** se pode mandar mais. As mensagens 2, 3 e 4 só vão para quem disser sim.

**Regras**
- Envie da conta comercial, uma pessoa por vez, em horário comercial. Nada de lista de transmissão nem lista comprada. A orientação da ANPD trata o consentimento como necessário para disparo em massa [33].
- Anote dia, hora e texto do "sim". Quem pedir para sair, sai na hora, sem novo contato [33][34].
- Sem resposta à primeira mensagem: pare. Não insista.
- O contrato prevê guardar os dados do contato por até 12 meses. Apague antes se a pessoa pedir.

**Mensagem 1, no mesmo dia útil**
> Oi, [nome]! Aqui é [seu nome], do CampoPet. Você deixou seu contato no nosso site e pediu informações sobre o plano [plano].
> Para eu indicar o certo: quantas pessoas usam o sistema aí e você precisa emitir nota?
> Posso te mandar mais 3 mensagens nos próximos dias, com dicas e a liberação do teste? Responda SIM ou NÃO. Se quiser que eu apague seus dados, é só pedir.

**Mensagem 2, um dia depois do SIM**
> Oi, [nome]! Dá para testar sem cadastro: [link da demonstração].
> Experimente vender 2,5 kg de ração no balcão de demonstração e veja o valor sair pelo peso.
> Quer que eu mostre o resto em 10 minutos? Tenho [dia] às [hora] ou [dia] às [hora].
> Para não receber mais, responda SAIR.

**Mensagem 3, três dias depois**
> [nome], posso liberar seu teste de 20 dias, sem cartão. É um por empresa.
> Para começar bem, separe 20 produtos que mais vendem, com preço e validade, e escolha quem vai ficar no caixa.
> Quer que eu libere? Para não receber mais, responda SAIR.

**Mensagem 4, sete dias depois**
> Oi, [nome]. Esta é a última mensagem que combinamos.
> Se fizer sentido, o plano [plano] custa R$ [valor] por mês e, no mensal, você cancela sem multa. Se não for a hora, tudo bem: não escrevo mais. Quando quiser, é só chamar aqui.

**Resposta para SAIR**
> Pronto, [nome]. Você não recebe mais mensagens nossas. Quer que eu apague também seu nome e telefone?

---

## 7. Contador parceiro

Fale primeiro com contadores que já atendem clientes da região. **Não ofereça comissão nem desconto**: o dono ainda não definiu. Espere a primeira nota autorizada antes de começar.

### E-mail
**Assunto:** Agropecuárias e pet shops do seu escritório: XML do mês num arquivo só

> Olá, [nome].
>
> Sou [seu nome], do CampoPet, um sistema de balcão, estoque e notas para agropecuária e pet shop. Encontrei seu contato em [origem pública].
>
> Três pontos que tocam no seu trabalho:
> - o cliente baixa os XML do mês num ZIP e envia para você;
> - a loja confirma uma tabela de impostos com a sua orientação, e os produtos seguem essa tabela;
> - a tela Fiscal mostra o que falta para emitir: certificado, dados da empresa e tabela.
>
> O sistema não faz contabilidade, SPED nem folha, e há casos que não calcula, como ICMS-ST. Envio a lista completa.
>
> Você teria 15 minutos para ver a tela e dizer o que falta para o seu escritório? Pode ser [dia] às [hora].
>
> Se preferir não receber outro e-mail, responda "não" e eu retiro seu contato.
>
> [seu nome, empresa, telefone]

### Ligação (3 minutos)
1. "Oi, [nome], aqui é [seu nome], do CampoPet. Peguei seu número em [origem]. Tem 3 minutos? Se não quiser contato, eu retiro agora."
2. "Você atende agropecuária ou pet shop? O que mais atrasa: XML que não chega, imposto cadastrado errado ou nota rejeitada?"
3. Ouça e responda só ao ponto citado, com a tela que existe.
4. "Não faz SPED nem calcula ICMS-ST. Prefiro dizer antes."
5. "Posso mostrar em 15 minutos e ouvir sua opinião sobre a tabela de impostos?"
6. Se perguntar de comissão: "Ainda não temos programa definido. Anoto seu interesse e volto com uma resposta por escrito."

---

## 8. Respostas a seis objeções

**1. "Está caro."**
> "O que você usa hoje e quanto custa? Se você não emite nota e tem 1 caixa, o Starter sai por R$ 76,40. Se emite, o Essential sai por R$ 144,40, com 5 pessoas e 500 notas por mês. No mensal você cancela sem multa. Teste 20 dias e compare com o que perde hoje em produto vencido e conta de fiado esquecida."

Não prometa economia em reais.

**2. "Já tenho sistema."**
> "Ótimo. Ele vende por quilo, avisa validade e funciona sem internet? Se faz tudo isso e você está satisfeito, talvez não valha a troca. Se falta algo, teste só essa parte durante os 20 dias, sem desligar o atual."

Avise: não há importação de cadastro de outro sistema. Produto novo pode entrar pelo XML da nota de compra (depois é preciso pôr o preço no Catálogo) ou ser cadastrado na tela.

**3. "Minha internet cai."**
> "Com o caixa aberto, a venda continua e fica guardada no aparelho. Quando a conexão volta, ela é enviada. O que não funciona sem internet: abrir o caixa, gerar o QR do Pix e emitir a nota."

**4. "Tenho medo de não saber usar."**
> "Comece com 20 produtos. O caixa entra direto na tela de venda e vê só as telas do trabalho dele. Antes de decidir, abra o balcão de demonstração, sem cadastro."

Treinamento e visita não estão no contrato, e o suporte responde em até 5 dias. Só ofereça ajuda extra se o dono aprovar.

**5. "E a nota fiscal?"**
Enquanto não houver nota autorizada de verdade:
> "A emissão está pronta no sistema, e estamos fechando os testes com a SEFAZ. Prefiro que você use primeiro o balcão, o estoque e o fiado, e ligue a nota quando seu contador e nós confirmarmos."

Depois da primeira autorização:
> "Emite NFC-e, NF-e e NFS-e com o seu certificado A1. Seu contador confere a tabela de impostos. Alguns casos ficam de fora: ICMS-ST a calcular, DIFAL no regime normal e NFS-e em cidade com sistema próprio para regime normal. Me diga seu regime e sua cidade, e eu confirmo antes de você contratar."

**6. "E se eu quiser sair?"**
> "No mensal, cancela sem multa. No anual, devolvemos os meses inteiros não usados. Nos primeiros 7 dias, devolvemos tudo. Depois do fim, você tem 90 dias para pedir uma cópia dos dados."

---

## 9. Calendário de 4 semanas e o que medir

**Condição para começar:** decidir quem responde os contatos.

| Semana | Segunda | Quarta | Sexta | Bastidor |
|---|---|---|---|---|
| 1 (04 a 08/01/2027) | Vídeo 1, saco e quilo | Foto do caderno de fiado: "Você ainda usa?" | Convite para a demonstração sem cadastro | Visitar ou ligar para 10 agropecuárias da região |
| 2 (11 a 15/01) | Vídeo 3, fiado | Passo a passo: como definir limite por cliente | Vídeo 2, validade | 5 demonstrações de 10 minutos |
| 3 (18 a 22/01) | Vídeo 4, sem internet | Lista: o que funciona e o que não funciona sem internet | Vídeo 6, loja no link | 10 pet shops que vendem ração |
| 4 (25 a 29/01) | Vídeo 5, quem vê o quê | Perguntas e respostas: preço, cancelamento, equipe | Resumo do mês e convite para o teste | Contadores, **se** já houver nota autorizada; revisar os números |

Canais: Instagram, Status do WhatsApp e Google Meu Negócio com o mesmo vídeo. Só pague anúncio depois de saber qual vídeo traz contato, e veja antes se o texto de privacidade precisa mudar.

### O que medir

Uma planilha basta. Atualize toda sexta.

| Número | Como contar hoje | Para que serve |
|---|---|---|
| Contatos por semana e origem | Lista de contatos do administrador; pergunte "onde nos viu?" | Saber qual vídeo ou visita funciona |
| Tempo até a primeira resposta | Hora do contato e hora da mensagem 1 | Meta interna: mesmo dia útil |
| Contatos que viraram demonstração | Planilha | Ver se a primeira mensagem está boa |
| Demonstrações que viraram teste | Planilha | Ver se a demonstração convence |
| Testes com venda registrada na primeira semana | Perguntar ao cliente no 3º e no 7º dia | Quem não vende no começo costuma precisar de ajuda |
| Testes que viraram assinatura, por plano | Lista de assinaturas | Resultado final |
| Motivo de quem não fechou | Planilha, uma frase | Decidir o que construir |
| Pedidos para sair | Planilha | Se crescer, reduza as mensagens |

Não há metas de conversão aqui porque não existe histórico. As primeiras 4 semanas servem de base.

---

## 10. Melhorias que ajudariam a vender (só lista)

### Textos que prometiam mais do que o sistema entrega

Corrigidos nas telas: o selo "Mais Popular", a balança e a nota como se fossem de todos os planos, a "entrega na região" em toda loja, a "Recompra Preditiva", a "Previsão inteligente" e a baixa "em 1 clique".

Falta o dono decidir: a Curva ABC é só do Pro? O plano e o contrato dizem que sim (`src/lib/plans.ts`, `server/contractTermText.ts`), mas a aba aparece em todos os planos (`src/components/StockView.tsx`).

### Prioridade alta

1. **Autorizar a primeira nota em homologação e depois em produção.** Sem isso, metade da oferta não pode ser anunciada (`docs/fiscal-homologacao.md`).
2. **Abrir a contratação pelo site**, hoje fechada (`docs/contratacao.md`).
3. **Contar as novidades na página de planos:** cargos, dados escondidos e fiado do caixa (`PlansShowcasePage.tsx`).
4. **Perguntas frequentes na página de planos:** certificado, casos fiscais fora, internet, cancelamento, suporte, troca de sistema.
5. **Formulário de contato:** tipo de loja, cidade, "onde nos viu?", link de privacidade e aceite separado para novidades (`PlansShowcasePage.tsx`, `server/app.ts`).
6. **Avisar que Starter com adicional fiscal custa mais que o Essential**, ou rever o preço do adicional.

### Prioridade média

7. Baixa parcial do fiado (`OpenCreditPanel.tsx`, `SettleEntryDialog.tsx`).
8. Botão "Chamar no WhatsApp" na lista de clientes sem compra, só para quem aceitou receber (`FinancialView.tsx:346`).
9. Relatório de vendas por período, forma de pagamento e pessoa do caixa.
10. Importar produtos e clientes por planilha. Reduz a principal barreira de troca.
11. Imagem de compartilhamento e descrição sem "PWA" e "FEFO" (`index.html:9`, `:14`, `:17`).
12. Prints ou vídeo curto das telas na página de planos.

### Prioridade para crescer em pet shop

13. Agenda de banho e tosa com pacotes. SimplesVet, Vetus e Vetwork têm.
14. Comissão por pessoa.
15. Página para contadores, com a lista do que o sistema faz e não faz.

---

## 11. Antes de publicar qualquer peça

- [ ] A função aparece na tela da loja de demonstração, no plano citado?
- [ ] Não há "o melhor", "o único", "garantido", número de clientes, prêmio ou depoimento?
- [ ] Nenhum concorrente é citado?
- [ ] Não há dado de cliente real na imagem?
- [ ] Se fala de nota: já existe nota autorizada de verdade?
- [ ] Não promete backup diário, suporte 24 horas, treinamento, visita ou migração?
- [ ] O preço bate com `src/lib/plans.ts` no dia da publicação?

### Dúvidas para o dono

1. Já houve nota autorizada em homologação ou produção? Quando será o teste?
2. Quando a contratação pelo site será aberta?
3. Quem responde os contatos e qual o prazo real de suporte? O contrato fala em até 5 dias.
4. Haverá ajuda para cadastrar os produtos ou trocar de sistema? Tem custo?
5. Contador que indica ganha algo? O quê?
6. A Curva ABC é do Pro ou de todos os planos?
7. Cópias de segurança e verificação em duas etapas já estão ligadas?
8. O foco agora pode ser agropecuária e pet shop de produto, deixando banho e tosa para depois?

---

## 12. Fontes

Todas consultadas em 30/12/2026, por resumo de busca. As páginas não puderam ser abertas.

1. SimplesVet, planos e preços: https://simples.vet/precos/
2. SimplesVet, limite de notas do plano Básico: https://suporte.simples.vet/pt-BR/articles/9773808-o-que-fazer-se-o-limite-de-notas-fiscais-no-plano-pet-shop-basico-for-atingido
3. SimplesVet, diferenças entre os planos: https://suporte.simples.vet/pt-BR/articles/9558891-quais-as-diferencas-entre-os-planos-do-simplesvet
4. SimplesVet, página para pet shop, banho e tosa: https://simples.vet/petshop-banho-e-tosa/
5. Vetus, página oficial com planos: https://vetus.com.br/new/
6. Compra da Vetus pela Petlove: https://www.baguete.com.br/noticias/petlove-adquire-vetus
7. Vetwork, planos: https://vetwork.com.br/planos
8. GestãoClick, página inicial com planos: https://gestaoclick.com.br/
9. GestãoClick, loja de rações: https://gestaoclick.com.br/segmentos/programa-para-loja-de-racoes/
10. GranMoney, pet shop: https://granmoney.com/sistema-para-pet-shop
11. WinPro, agropecuária: https://winpro.com.br/sistemas/agropecuaria
12. Empresarius, agropecuária e pet shop: https://empresarius.com.br/sistema-para-agropecuarias-e-pet-shops/ e loja: https://empresarius.com.br/sistema-para-loja/
13. AgroPet ERP: https://agropetrosario.com.br/
14. Agrotis, revendas: https://suporte.agrotis.com/software/revendas-e-distribuidoras-agricolas/ e receituário: https://suporte.agrotis.com/receituario-agronomico/
15. Siagri Essencial e Simer: https://www.agrolink.com.br/noticias/tecnologia-melhora-gestao-de-pequenos-negocios-do-agro_448558.html
16. Bling, planos: https://www.bling.com.br/planos-e-precos
17. Bling, mudança de planos em 2026: https://ajuda.bling.com.br/hc/pt-br/articles/30224184866583
18. Olist ERP, planos: https://olist.com/blog/gestao-empresarial/negocio-e-pessoas/planos-erp-da-olist/ e https://tiny.com.br/planos
19. Olist, plano PDV: https://ajuda.olist.com/erp-primeiros-passos-no-plano-pdv/como-funciona-o-plano-pdv
20. Olist, PDV só on-line: https://olist.com/sistema-pdv/plano-pdv-frente-de-caixa/
21. Nex, planos: https://www.nextar.com.br/pl4nos
22. Nex, outra página de preços: https://www.nextar.com.br/precos
23. MarketUP, PDV e planos: https://suporte.marketup.com/hc/pt-br/articles/33735591352852 e https://suporte.marketup.com/hc/pt-br/articles/15856673237268
24. SIGE Cloud, preço de entrada: https://www.sigecloud.com.br/blog/sige-cloud-vs-omie-comparativo
25. SIGE Cloud, ajuda: https://ajuda.sigecloud.com.br/category/sige-cloud/
26. SIGE Cloud, planos: https://www.sigecloud.com.br/planos
27. Hiper, planos: https://hiper.com.br/planos/ ; segmentos: https://hiper.com.br/web-stories/mais-de-30-segmentos-varejo/ ; preço não publicado: https://hackceleration.com/pt/labs/melhor/sistema-para-padaria
28. Conta Azul, planos: https://contaazul.com/planos/
29. Conta Azul, PDV como serviço adicional: https://ajuda.contaazul.com/hc/pt-br/articles/30124525721485
30. vhsys, valores do PDV e do Completo: https://www.vhsys.com.br/segmentos/sistema-para-loja-de-brinquedos/
31. vhsys, pet shop: https://www.vhsys.com.br/segmentos/pet-shops/
32. vhsys, planos e fidelidade: https://www.vhsys.com.br/planos-e-precos/
33. ANPD, perguntas frequentes: https://www.gov.br/anpd/pt-br/acesso-a-informacao/perguntas-frequentes/perguntas-frequentes
34. LGPD, Lei 13.709/2018: https://www.planalto.gov.br/ccivil_03/_ato2015-2018/2018/lei/l13709.htm

**Arquivos do repositório usados:** `src/lib/plans.ts`, `src/lib/permissions.ts`, `src/components/` (PlansShowcasePage, PdvPosView, StockView, CustomersView, OpenCreditPanel, SettleEntryDialog, Privacy, FinancialView, FiscalHubView, CustomerStorefrontView, StorefrontLinkCard, LoginScreen), `server/contractTermText.ts`, `server/app.ts`, `docs/contratacao.md`, `docs/seguranca.md`, `docs/fiscal-homologacao.md`, `AGENTS.md`.
