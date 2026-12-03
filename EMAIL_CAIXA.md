# Email por caixa própria (`email_caixa`)

O Maestro envia e lê email direto por uma caixa do operador (SMTP e IMAP), sem plataforma de disparo. Feito para volume baixo, com propostas escritas uma a uma.

## Configurar

1. No provedor da caixa, habilite o acesso SMTP e IMAP por outros aplicativos. Em alguns provedores isso vem desligado e a autenticação falha com `535`.
2. Configure MX, SPF, DKIM e DMARC no DNS do domínio.
3. No Maestro, em Setup → Integrações → Email (caixa própria): endereço, senha, nome do remetente, assinatura e servidores. O padrão é Titan (`smtp.titan.email:465`, `imap.titan.email:993`).
4. Use "Testar conexão", que confere envio e leitura.

## Regras de envio

- Todo email precisa de aprovação de uma pessoa. O canal email nunca entra em fluxo automático.
- Intervalo mínimo de 10 minutos entre emails. A ação aprovada espera a vez e sai sozinha.
- Limite padrão de 5 por dia enquanto o operador não alterar. Suba aos poucos (5, 10, 15, 20 por dia, uma etapa por semana).
- O primeiro email precisa de uma linha `Assunto:`.
- Quem ainda não respondeu recebe a frase de saída ("responder sair") e o cabeçalho `List-Unsubscribe`.
- As respostas seguem o mesmo fio (`In-Reply-To`, `References`).
- Com a caixa própria ativa, ela tem preferência sobre o Instantly.

## Leitura da caixa

- Roda a cada ciclo do `agent-loop` (15 minutos), olhando os últimos 3 dias, somente leitura (`EXAMINE` e `BODY.PEEK`).
- Só trata conversa de quem o Maestro procurou. Não repete mensagem já tratada e ignora resposta automática.
- Devolução definitiva (5.x.x) vai para a supressão e cancela as ações pendentes do endereço.
- "sair" descadastra. A frase de saída citada na resposta é removida antes dessa avaliação.
- O resultado fica em `ciclo_log.resumo.caixa`. Falha de leitura conta como erro da rodada (Setup → Visão geral) e gera um aviso por dia, se os avisos por email estiverem configurados. Três rodadas seguidas com erro fazem o vigia (`watchdog`) falhar.

## Código

| Arquivo (`supabase/functions/_shared/`) | Conteúdo |
|---|---|
| `caixa.ts` | Regras puras: montagem do email, limpeza de citação, resposta automática, devoluções |
| `caixa_rede.ts` | Envio SMTP, teste de conexão e leitura (`lerCaixas`) |
| `imap.ts` | Leitor IMAP próprio sobre `Deno.connectTls` |

O leitor IMAP é próprio porque a biblioteca `imapflow` funciona no Deno local, mas trava nas Edge Functions logo depois do primeiro comando.

## Teste de ponta a ponta

Ainda não foi feito: não houve envio real nem leitura confirmada de resposta. Fazer em dia útil, entre 9h e 18h.

1. Crie uma campanha de teste: fonte somente CSV, canal somente Email, score mínimo 0.
2. Importe um CSV com um único contato, um endereço seu.
3. Aprove somente a ação desse contato.
4. Confira a chegada (entrada ou spam), o remetente, o assunto, a assinatura e a frase de saída.
5. Responda com texto normal. Em até 15 minutos a resposta deve aparecer na Caixa de Entrada, uma vez só.
6. Aprove uma resposta e confira o mesmo fio e o intervalo de 10 minutos.
7. Responda só "sair": o endereço entra na supressão e as ações pendentes dele não saem.
8. Se algo não aparecer, veja Setup → Visão geral e o campo `caixa` em `ciclo_log.resumo`.
