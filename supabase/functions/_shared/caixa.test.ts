import { assert, assertEquals, assertThrows } from 'jsr:@std/assert@1'
import { anteriorAoContato, caixaDe, devolvidos, ehRespostaAutomatica, htmlParaTexto, limparCitacao, LINHA_SAIDA, montarEmail, textoDaResposta } from './caixa.ts'
import { deQuem } from './caixa_rede.ts'
import { ERRO_LIMITE, ERRO_RITMO, executeAction } from './execute.ts'
import { limiteDiario } from './limites.ts'
import { memSb } from './mem_sb.ts'
import { ehOptOut } from './optout.ts'
import { processarEmail } from './processadores.ts'

const caixa = caixaDe({ email: 'Arthur@Exemplo.com', senha: 'x', nome_remetente: 'Arthur Morato', assinatura: 'Arthur' })
const citado = `\n\nEm ter., 2 de dez. de 2026 às 10:00, Arthur <arthur@exemplo.com>\nescreveu:\n> Olá, tudo bem?\n> ${LINHA_SAIDA}`

Deno.test('caixaDe: usa os servidores da Titan por padrão e exige senha', () => {
  assertEquals([caixa.email, caixa.smtp_host, caixa.smtp_port, caixa.imap_port], ['arthur@exemplo.com', 'smtp.titan.email', 465, 993])
  assertThrows(() => caixaDe({ email: 'a@b.com' }))
})

Deno.test('primeiro email: assunto, assinatura, porta de saída e List-Unsubscribe', () => {
  const m = montarEmail(caixa, { para: 'p@assoc.org', assunto: 'Parceria', corpo: 'Olá.', id: 'abc' })
  assertEquals(m.subject, 'Parceria')
  assertEquals(m.text, `Olá.\n\nArthur\n\n${LINHA_SAIDA}`)
  assertEquals(m.messageId, '<abc@exemplo.com>')
  assert(m.headers['List-Unsubscribe'].includes('subject=sair'))
  assertEquals(m.inReplyTo, undefined)
})

Deno.test('primeiro email sem assunto não sai', () => {
  assertThrows(() => montarEmail(caixa, { para: 'p@assoc.org', assunto: null, corpo: 'Olá.' }))
})

Deno.test('follow-up segue o fio e mantém a porta de saída', () => {
  const m = montarEmail(caixa, { para: 'p@assoc.org', assunto: null, corpo: 'Voltando.', envioAnterior: { email_message_id: '<1@x>', subject: 'Parceria' } })
  assertEquals([m.subject, m.inReplyTo], ['Re: Parceria', '<1@x>'])
  assert(m.text.includes(LINHA_SAIDA))
})

Deno.test('resposta vai para quem escreveu, no fio, sem rodapé de saída', () => {
  const m = montarEmail(caixa, { para: 'contato@assoc.org', assunto: null, corpo: 'Combinado.', resposta: { email_message_id: '<2@y>', references: '<1@x>', subject: 'Re: Parceria', from: 'presidente@assoc.org' } })
  assertEquals([m.to, m.subject, m.references], ['presidente@assoc.org', 'Re: Parceria', '<1@x> <2@y>'])
  assert(!m.text.includes(LINHA_SAIDA))
})

Deno.test('assinatura em HTML: o corpo é escapado, a porta de saída continua e o texto puro segue junto', () => {
  const comHtml = caixaDe({ email: 'a@exemplo.com', senha: 'x', assinatura: 'Arthur', assinatura_html: '<table><tr><td>Arthur</td></tr></table>' })
  const m = montarEmail(comHtml, { para: 'p@assoc.org', assunto: 'Parceria', corpo: 'Olá <b>.\nTudo bem?' })
  assert(m.html?.includes('Olá &lt;b&gt;.<br>Tudo bem?'))
  assert(m.html?.includes('<table><tr><td>Arthur</td></tr></table>'))
  assert(m.html?.includes('responder &quot;sair&quot;'))
  assert(m.text.includes(`Arthur\n\n${LINHA_SAIDA}`))
  assert(!montarEmail(comHtml, { para: 'p@assoc.org', assunto: null, corpo: 'Ok.', resposta: { email_message_id: '<2@y>', subject: 'Parceria' } }).html?.includes('sair'))
  assertEquals(montarEmail(caixa, { para: 'p@assoc.org', assunto: 'Parceria', corpo: 'Olá.' }).html, undefined)
})

Deno.test('a nossa frase de saída citada não descadastra quem respondeu com interesse', () => {
  const texto = textoDaResposta(`Tenho interesse, vamos conversar.${citado}`)
  assertEquals(texto, 'Tenho interesse, vamos conversar.')
  assert(!ehOptOut(texto))
})

Deno.test('citação do Outlook e resposta escrita embaixo', () => {
  assertEquals(limparCitacao('Pode sim.\n\nDe: Arthur <a@b.com>\nEnviado: terça\nPara: x\n\nOlá'), 'Pode sim.')
  assertEquals(limparCitacao(`> Olá, tudo bem?\n> ${LINHA_SAIDA}\n\nPode ser quinta.`), 'Pode ser quinta.')
})

Deno.test('"sair" vale mesmo com assinatura longa embaixo', () => {
  const texto = textoDaResposta(`Sair\n\nMaria Souza\nPresidente da Associação Comercial e Industrial\nTelefone 32 0000 0000${citado}`)
  assert(ehOptOut(texto))
})

Deno.test('html vira texto sem o trecho citado', () => {
  assertEquals(htmlParaTexto('<div>Pode sim</div><blockquote><p>antigo</p></blockquote>'), 'Pode sim')
})

Deno.test('resposta automática pelos cabeçalhos', () => {
  assert(ehRespostaAutomatica('Auto-Submitted: auto-replied\r\n'))
  assert(!ehRespostaAutomatica('Auto-Submitted: no\r\nReferences: <1@x>\r\n'))
})

Deno.test('devolução: só falha definitiva bloqueia o endereço', () => {
  const dsn = 'Content-Type: message/delivery-status\n\nReporting-MTA: dns; mx\n\nFinal-Recipient: rfc822; Nao.Existe@assoc.org\nAction: failed\nStatus: 5.1.1\n\nFinal-Recipient: rfc822; cheia@assoc.org\nAction: delayed\nStatus: 4.2.2\n'
  assertEquals(devolvidos(dsn), ['nao.existe@assoc.org'])
  assertEquals(devolvidos('550 5.1.1 sem relatório estruturado'), [])
})

const RELOGIO = new Date('2026-11-03T13:00:00Z') // terça-feira, 10h em Brasília
const fila = (ws: string, interacoes: Record<string, unknown>[]) =>
  memSb({
    fila_acoes: [{ id: 'f1', workspace_id: ws, prospect_id: 'p1', campanha_id: 'c1', canal: 'email', mensagem: 'Assunto: Parceria\nOlá.', mensagem_editada: null, tipo: 'primeira_mensagem', status: 'aprovada', executada_em: null, erro_execucao: null, criado_em: RELOGIO.toISOString() }],
    prospects: [{ id: 'p1', workspace_id: ws, campanha_id: 'c1', fonte: 'importacao', status: 'novo', nome_empresa: 'Associação', nome_contato: null, email: 'contato@assoc.org', whatsapp: null }],
    campanhas: [{ id: 'c1', canais: ['email'] }],
    supressoes: [],
    prospect_estado: [],
    prospect_interacoes: interacoes,
    integracoes: [{ workspace_id: ws, tipo: 'email_caixa', ativo: true, config: { email: 'a@exemplo.com', senha: 'x' } }],
  })
const enviado = (minutosAtras: number, i: number) => ({ id: `i${i}`, prospect_id: `outro${i}`, canal: 'email', direcao: 'out', enviado_em: new Date(RELOGIO.getTime() - minutosAtras * 60e3).toISOString(), metadata: {} })

Deno.test('caixa própria: outro email há menos de 10 min, a ação segue aprovada e sem erro', async () => {
  const { sb, db } = fila('ws-caixa-1', [enviado(3, 1)])
  const r = await executeAction(sb, 'f1', RELOGIO)
  assert(r.detalhe.startsWith(ERRO_RITMO), r.detalhe)
  assertEquals([db.fila_acoes[0].status, db.fila_acoes[0].executada_em, db.fila_acoes[0].erro_execucao], ['aprovada', null, null])
})

Deno.test('caixa própria: sem limite configurado valem 5 por dia', async () => {
  // A contagem do dia usa o relógio real (limites.ts), então estes envios são de agora.
  const { sb } = fila('ws-caixa-2', [1, 2, 3, 4, 5].map((i) => ({ ...enviado(0, i), enviado_em: new Date().toISOString() })))
  assertEquals(await limiteDiario(sb, 'ws-caixa-2', 'email'), 5)
  const r = await executeAction(sb, 'f1', RELOGIO)
  assert(r.detalhe.startsWith(ERRO_LIMITE), r.detalhe)
})

Deno.test('resposta lida da caixa pedindo para sair entra na supressão', async () => {
  const { sb, db } = fila('ws-caixa-3', [])
  await processarEmail(sb, 'ws-caixa-3', { event_type: 'caixa_reply', lead_email: 'contato@assoc.org', from: 'contato@assoc.org', reply_text: 'sair', message_id: '<9@y>', reply_subject: 'Re: Parceria' }, {})
  assertEquals(db.supressoes.map((s: { valor: string }) => s.valor), ['contato@assoc.org'])
  assertEquals(db.prospect_interacoes[0].metadata.email_message_id, '<9@y>')
})

Deno.test('assinatura automática do celular não entra no texto; frase da pessoa fica', () => {
  assertEquals(textoDaResposta('Claro! Quero saber mais!\n\nObter o Outlook para iOS<https://aka.ms/o0ukef>'), 'Claro! Quero saber mais!')
  for (const a of ['Enviado do meu iPhone', 'Sent from my iPhone', 'Enviado do meu Galaxy S24', 'Get Outlook for Android']) assertEquals(limparCitacao(`Pode ser.\n\n${a}`), 'Pode ser.')
  assertEquals(limparCitacao('Enviado do meu iPhone o contrato, pode conferir?'), 'Enviado do meu iPhone o contrato, pode conferir?')
  assert(ehOptOut(textoDaResposta('sair\n\nEnviado do meu iPhone')))
})

Deno.test('email que chegou antes do primeiro contato não conta como resposta', async () => {
  const envio = '2026-12-04T19:36:00Z'
  assert(anteriorAoContato(new Date('2026-12-03T12:00:00Z'), envio))
  assert(!anteriorAoContato(new Date('2026-12-04T19:35:00Z'), envio)) // dentro da folga de relógio
  assert(!anteriorAoContato(new Date('2026-12-04T19:38:00Z'), envio))
  assert(!anteriorAoContato(null, envio))

  const linha = (id: string, enviado_em: string, message: string) => ({ id, canal: 'email', direcao: 'out', enviado_em, metadata: { email_message_id: message }, prospects: { email: 'contato@assoc.org', workspace_id: 'w' } })
  const { sb } = memSb({ prospect_interacoes: [linha('i2', '2026-12-06T12:00:00Z', '<2@x>'), linha('i1', envio, '<1@x>')] })
  const quem = (refs: string[], quando: string) => deQuem(sb, 'w', refs, 'contato@assoc.org', new Date(quando))
  assertEquals(await quem([], '2026-12-03T12:00:00Z'), null)
  assertEquals(await quem([], '2026-12-05T12:00:00Z'), 'contato@assoc.org') // vale o primeiro envio, não o último
  assertEquals(await quem(['<1@x>'], '2026-12-03T12:00:00Z'), 'contato@assoc.org') // respondeu no nosso fio: é resposta
})
