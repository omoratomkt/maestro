// deno-lint-ignore-file no-explicit-any
// Conversa assumida por uma pessoa, lead perdido e pausa da IA: o que muda no tratamento das mensagens e nas decisões do agente.
import { assert, assertEquals } from 'jsr:@std/assert@1'
import { linkPersonalizado, linksNaoAutorizados, proposeNextAction } from './agent.ts'
import { assumirConversa, devolverConversa, enviarMensagemManual } from './conversa.ts'
import { comCrmSimulado, CONFIG_CRM_TESTE, criarCrmSimulado, OPCOES_CRM_TESTE } from './crm_simulador.ts'
import { handleInbound } from './inbound.ts'
import { qualifyProspect } from './qualify.ts'
import { memSb } from './mem_sb.ts'

const RELOGIO = new Date('2026-11-03T13:00:00Z') // terça-feira, 10h em Brasília
const FORA_DO_HORARIO = new Date('2026-11-07T15:00:00Z') // sábado
let n = 0

function cenario(over: Record<string, any[]> = {}, prospect: Record<string, any> = {}, comCrm = true) {
  const ws = `ws-conv-${++n}`
  const dados = memSb({
    prospects: [{ id: 'p1', workspace_id: ws, campanha_id: 'c1', fonte: 'google_places', status: 'engajado', nome_empresa: 'Clínica', nome_contato: 'Ana', whatsapp: '(11) 98765-4321', whatsapp_normalizado: '5511987654321', email: 'ana@clinica.com', instagram_handle: null, linkedin_url: null, ...prospect }],
    campanhas: [{ id: 'c1', canais: ['whatsapp_evolution'], status: 'ativa' }],
    fila_acoes: [],
    supressoes: [],
    prospect_interacoes: [{ id: 'i0', prospect_id: 'p1', canal: 'whatsapp', direcao: 'out', conteudo: 'Oi', enviado_em: '2026-11-02T12:00:00Z', metadata: {} }],
    prospect_estado: [{ prospect_id: 'p1', pausa_humano: false, aguardando: 'resposta', proxima_acao_em: '2026-11-10T12:00:00Z' }],
    leads_qualificados: [],
    crm_sincronizacao: [],
    notificacoes_log: [],
    integracoes: [
      { workspace_id: ws, tipo: 'whatsapp_evolution', ativo: true, config: { base_url: 'https://evolution.exemplo.invalid', instance: 'inst', api_key: 'chave-de-teste' } },
      ...(comCrm ? [{ workspace_id: ws, tipo: 'morato_crm', ativo: true, config: CONFIG_CRM_TESTE }] : []),
    ],
    ...over,
  })
  return { ...dados, ws }
}

async function comEvolution<T>(fn: (ev: { envios: number }) => Promise<T>, resposta = 200, crm = criarCrmSimulado(OPCOES_CRM_TESTE)): Promise<T> {
  const original = globalThis.fetch
  const ev = { envios: 0 }
  globalThis.fetch = (async (url: any, init: any) => {
    const u = String(url)
    if (u.includes('crm.exemplo.invalid')) return await crm.fetch(url, init)
    if (u.includes('evolution.exemplo.invalid')) {
      ev.envios++
      return new Response(resposta === 200 ? JSON.stringify({ key: { id: 'wamid1' } }) : 'erro', { status: resposta })
    }
    return new Response('{}', { status: 200 })
  }) as typeof fetch
  try {
    return await fn(ev)
  } finally {
    globalThis.fetch = original
  }
}

// ───────────────────────────── assumir, devolver, enviar

Deno.test('assumirConversa: a IA sai do lead e as propostas abertas dela são canceladas', async () => {
  const { sb, db } = cenario({ fila_acoes: [{ id: 'f1', prospect_id: 'p1', status: 'pendente', executada_em: null }, { id: 'f2', prospect_id: 'p1', status: 'aprovada', executada_em: null }, { id: 'f3', prospect_id: 'p1', status: 'executada' }] })
  await assumirConversa(sb, 'p1')
  assertEquals(db.prospect_estado[0].pausa_humano, true)
  assertEquals(db.prospect_estado[0].proxima_acao_em, null)
  assertEquals(db.fila_acoes.map((f: any) => f.status), ['cancelada', 'cancelada', 'executada'])
})

Deno.test('devolverConversa: a IA volta, mas nada é proposto sozinho', async () => {
  const { sb, db } = cenario({ prospect_estado: [{ prospect_id: 'p1', pausa_humano: true }] })
  await devolverConversa(sb, 'p1')
  assertEquals([db.prospect_estado[0].pausa_humano, db.prospect_estado[0].proxima_acao_em], [false, null])
})

Deno.test('enviarMensagemManual: sai pelo canal, aparece como "humano" no histórico e a IA fica pausada', async () => {
  const { sb, db } = cenario()
  const r = await comEvolution((ev) => enviarMensagemManual(sb, { prospect_id: 'p1', canal: 'whatsapp', texto: '  Oi Ana, posso ajudar!  ', usuario_id: 'u1', relogio: RELOGIO }).then((r) => ({ r, ev })))
  assertEquals(r.r.ok, true)
  assertEquals(r.r.aguardando, false)
  assertEquals(r.ev.envios, 1)
  const enviada = db.prospect_interacoes.find((i: any) => i.conteudo === 'Oi Ana, posso ajudar!')
  assertEquals(enviada.metadata.autor, 'humano')
  assertEquals(db.prospect_estado[0].pausa_humano, true)
  assertEquals(db.prospect_estado[0].proxima_acao_em, null, 'nada de follow-up da IA enquanto a pessoa conversa')
  assertEquals(db.fila_acoes[0].aprovada_por, 'u1')
})

Deno.test('enviarMensagemManual: cancela a proposta da IA que estava esperando', async () => {
  const { sb, db } = cenario({ fila_acoes: [{ id: 'fia', prospect_id: 'p1', status: 'pendente', executada_em: null }] })
  await comEvolution(() => enviarMensagemManual(sb, { prospect_id: 'p1', canal: 'whatsapp', texto: 'Oi', usuario_id: 'u1', relogio: RELOGIO }))
  assertEquals(db.fila_acoes.find((f: any) => f.id === 'fia').status, 'cancelada')
})

Deno.test('enviarMensagemManual: fora do horário comercial não sai agora e fica aprovada para a próxima janela', async () => {
  const { sb, db } = cenario()
  const { r, ev } = await comEvolution((ev) => enviarMensagemManual(sb, { prospect_id: 'p1', canal: 'whatsapp', texto: 'Oi', usuario_id: 'u1', relogio: FORA_DO_HORARIO }).then((r) => ({ r, ev })))
  assertEquals([r.ok, r.aguardando], [true, true])
  assertEquals(ev.envios, 0)
  assertEquals(db.fila_acoes[0].status, 'aprovada')
})

Deno.test('enviarMensagemManual: contato na lista de supressão não recebe, nem de uma pessoa', async () => {
  const c = cenario() // a lista de supressão é por workspace
  c.db.supressoes.push({ workspace_id: c.ws, tipo: 'whatsapp', valor: '5511987654321' })
  const r = await comEvolution((ev) => enviarMensagemManual(c.sb, { prospect_id: 'p1', canal: 'whatsapp', texto: 'Oi', usuario_id: 'u1', relogio: RELOGIO }).then((r) => ({ r, ev })))
  assertEquals(r.r.ok, false)
  assertEquals(r.ev.envios, 0)
  assert(r.r.detalhe.includes('supressão'), r.r.detalhe)
})

Deno.test('enviarMensagemManual: email dentro do intervalo entre envios espera na fila em vez de ser cancelado', async () => {
  const c = cenario()
  c.db.integracoes.push({ workspace_id: c.ws, tipo: 'email_caixa', ativo: true, config: { email: 'eu@exemplo.invalid', senha: 'senha-de-teste' } })
  c.db.prospect_interacoes.push({ id: 'ie', prospect_id: 'p1', canal: 'email', direcao: 'out', conteudo: 'Oi', enviado_em: new Date(RELOGIO.getTime() - 2 * 60e3).toISOString(), metadata: {} })
  const r = await comEvolution(() => enviarMensagemManual(c.sb, { prospect_id: 'p1', canal: 'email', texto: 'Segue o resumo', usuario_id: 'u1', relogio: RELOGIO }))
  assertEquals([r.ok, r.aguardando], [true, true], r.detalhe)
  assertEquals(c.db.fila_acoes[0].status, 'aprovada')
})

Deno.test('enviarMensagemManual: falha do canal não deixa a ação parada na fila', async () => {
  const { sb, db } = cenario()
  const r = await comEvolution(() => enviarMensagemManual(sb, { prospect_id: 'p1', canal: 'whatsapp', texto: 'Oi', usuario_id: 'u1', relogio: RELOGIO }), 500)
  assertEquals(r.ok, false)
  assertEquals(db.fila_acoes[0].status, 'cancelada')
})

Deno.test('enviarMensagemManual: valida o texto, o canal e o contato', async () => {
  const { sb } = cenario({}, { whatsapp: null, whatsapp_normalizado: null })
  const base = { prospect_id: 'p1', usuario_id: 'u1', relogio: RELOGIO }
  assertEquals((await enviarMensagemManual(sb, { ...base, canal: 'whatsapp', texto: '   ' })).ok, false)
  assertEquals((await enviarMensagemManual(sb, { ...base, canal: 'whatsapp', texto: 'x'.repeat(4001) })).ok, false)
  assertEquals((await enviarMensagemManual(sb, { ...base, canal: 'linkedin', texto: 'Oi' })).ok, false)
  assertEquals((await enviarMensagemManual(sb, { ...base, canal: 'whatsapp', texto: 'Oi' })).detalhe, 'Este contato não tem WhatsApp.')
  assertEquals((await enviarMensagemManual(sb, { ...base, prospect_id: 'inexistente', canal: 'whatsapp', texto: 'Oi' })).ok, false)
})

Deno.test('enviarMensagemManual: primeiro contato passa pela confirmação do CRM (cliente do CRM não recebe)', async () => {
  const { sb } = cenario({ prospect_interacoes: [] })
  const crm = criarCrmSimulado({ ...OPCOES_CRM_TESTE, categorias: { 'whatsapp:5511987654321': 'cliente' } })
  const r = await comEvolution((ev) => enviarMensagemManual(sb, { prospect_id: 'p1', canal: 'whatsapp', texto: 'Oi', usuario_id: 'u1', relogio: RELOGIO }).then((r) => ({ r, ev })), 200, crm)
  assertEquals(r.r.ok, false)
  assertEquals(r.ev.envios, 0)
})

// ───────────────────────────── tratamento das mensagens recebidas

const chamouModelo = (chamadas: { tabela: string; op: string; args: any[] }[]) => chamadas.some((c) => c.tabela === 'custos_uso' || (c.tabela === 'integracoes' && c.op === 'eq' && c.args[1] === 'anthropic'))
const msg = (texto: string, extra: Record<string, any> = {}) => ({ workspace_id: '', canal: 'whatsapp' as const, quem: { whatsapp: '5511987654321' }, texto, ...extra })

Deno.test('pessoa assumiu: a mensagem do lead é guardada e avisa quem atende, sem chamar a IA', async () => {
  const { sb, ws, db, chamadas } = cenario({ prospect_estado: [{ prospect_id: 'p1', pausa_humano: true }] })
  const r = await handleInbound(sb, { ...msg('Pode ser terça às 15h?'), workspace_id: ws })
  assertEquals(r.proximo, 'aguardando humano (pessoa assumiu)')
  assert(!chamouModelo(chamadas))
  assertEquals(db.prospect_interacoes.filter((i: any) => i.direcao === 'in').length, 1)
  assertEquals(db.prospect_estado[0].proxima_acao_em, null)
})

Deno.test('pessoa assumiu: pedido para sair continua valendo (tratado por código)', async () => {
  const { sb, ws, db } = cenario({ prospect_estado: [{ prospect_id: 'p1', pausa_humano: true }] })
  const r = await handleInbound(sb, { ...msg('Por favor, me remove da lista'), workspace_id: ws })
  assertEquals(r.proximo, 'suprimido')
  assertEquals(db.prospects[0].status, 'descartado')
})

Deno.test('escalada por código (áudio) deixa a IA pausada neste lead até alguém devolvê-lo', async () => {
  const { sb, ws, db, chamadas } = cenario()
  const r = await handleInbound(sb, { ...msg('[áudio]', { tipo: 'audio' }), workspace_id: ws })
  assertEquals(r.proximo, 'aguardando humano')
  assert(!chamouModelo(chamadas))
  assertEquals(db.prospect_estado[0].pausa_humano, true)
  assert(db.prospect_estado[0].pausa_humano_em)
})

Deno.test('escalada de lead já entregue ao CRM atualiza o lead lá (motivo "escalada")', async () => {
  const { sb, ws, db } = cenario({ leads_qualificados: [{ id: 'l1', prospect_id: 'p1', briefing: { dor_principal: 'Agenda vazia' }, score_temperatura: 7 }], campanhas: [{ id: 'c1', nome: 'Clínicas', canais: ['whatsapp_evolution'], status: 'ativa' }] })
  const crm = criarCrmSimulado(OPCOES_CRM_TESTE)
  await comCrmSimulado(crm, () => handleInbound(sb, { ...msg('Quero falar com um humano'), workspace_id: ws }))
  assertEquals(crm.leads.get('p1')?.motivo, 'escalada')
  assert(crm.leads.get('p1').briefing.includes('Passou para uma pessoa'))
  assertEquals(db.crm_sincronizacao[0].status, 'enviado')
})

Deno.test('pedido para sair: o CRM é avisado de cada contato do prospect', async () => {
  const { sb, ws, db } = cenario()
  const crm = criarCrmSimulado(OPCOES_CRM_TESTE)
  await comCrmSimulado(crm, () => handleInbound(sb, { ...msg('Quero sair da lista'), workspace_id: ws }))
  assertEquals(crm.descadastrados.map((d) => `${d.contato.canal}:${d.contato.valor}`).sort(), ['email:ana@clinica.com', 'whatsapp:5511987654321'])
  assert(db.supressoes.length >= 2)
})

Deno.test('pedido para sair com o CRM fora do ar: o pedido é aplicado aqui e o aviso espera na fila', async () => {
  const { sb, ws, db } = cenario()
  await comCrmSimulado(criarCrmSimulado({ ...OPCOES_CRM_TESTE, indisponivel: true }), () => handleInbound(sb, { ...msg('Quero sair da lista'), workspace_id: ws }))
  assertEquals(db.prospects[0].status, 'descartado')
  assertEquals(db.crm_sincronizacao.map((l: any) => l.status), ['erro', 'erro'])
})

Deno.test('lead perdido que escreve de novo continua perdido (quem reabre é a equipe no CRM)', async () => {
  const { sb, ws, db } = cenario({}, { status: 'perdido' })
  await handleInbound(sb, { ...msg('Quero falar com uma pessoa'), workspace_id: ws })
  assertEquals(db.prospects[0].status, 'perdido')
})

Deno.test('voltou a escrever: o aviso de "sem resposta" ao CRM é zerado', async () => {
  const { sb, ws, db } = cenario({ leads_qualificados: [{ id: 'l1', prospect_id: 'p1', crm_sem_resposta_em: '2026-11-01T00:00:00Z' }] })
  await handleInbound(sb, { ...msg('Quero sair da lista'), workspace_id: ws })
  assertEquals(db.leads_qualificados[0].crm_sem_resposta_em, null)
})

Deno.test('qualificação não desfaz o que o CRM decidiu: perdido e convertido continuam como estão, sem chamar a IA', async () => {
  for (const status of ['perdido', 'convertido']) {
    const { sb, chamadas } = cenario({}, { status })
    const r = await qualifyProspect(sb, 'p1')
    assertEquals([r.qualificado, r.motivo], [false, `status atual: ${status}`])
    assert(!chamouModelo(chamadas))
  }
})

// ───────────────────────────── decisões do agente

const decisoes = (over: Record<string, any[]> = {}, prospect: Record<string, any> = {}) => cenario(over, prospect, false)

Deno.test('agente: conversa com uma pessoa = não propõe nada', async () => {
  const { sb } = decisoes({ prospect_estado: [{ prospect_id: 'p1', pausa_humano: true }] })
  const r = await proposeNextAction(sb, 'p1')
  assertEquals(r.resultado, 'ignorado')
  assert((r as any).motivo.startsWith('pessoa assumiu'))
})

Deno.test('agente: lead perdido só recebe resposta quando a última mensagem é do lead (sem follow-up)', async () => {
  const semResposta = decisoes({}, { status: 'perdido' }) // a última mensagem é nossa
  const r1 = await proposeNextAction(semResposta.sb, 'p1', { followup: true })
  assertEquals(r1.resultado, 'ignorado')
  assert((r1 as any).motivo.startsWith('prospect perdido'))

  const escreveu = decisoes({ prospect_interacoes: [{ id: 'i0', prospect_id: 'p1', canal: 'whatsapp', direcao: 'out', conteudo: 'Oi', enviado_em: '2026-11-02T12:00:00Z', metadata: {} }, { id: 'i1', prospect_id: 'p1', canal: 'whatsapp', direcao: 'in', conteudo: 'Oi, voltei', enviado_em: '2026-11-03T12:00:00Z', metadata: {} }] }, { status: 'perdido' })
  const r2 = await proposeNextAction(escreveu.sb, 'p1').catch((e) => ({ resultado: 'seguiu', erro: String(e) }))
  assert(!((r2 as any).motivo ?? '').startsWith('prospect perdido'), 'com mensagem do lead o agente segue (aqui falha adiante por falta de IA configurada, o que prova que passou pela guarda)')
})

// ───────────────────────────── link do Cal.com

Deno.test('linkPersonalizado: preenche nome, email e telefone sem mexer no endereço; o guarda de links o aceita', () => {
  const base = 'https://cal.com/morato/30min'
  const link = linkPersonalizado(base, { nome_contato: 'Ana Souza', email: 'Ana@Clinica.com', whatsapp: '(11) 8765-4321' })
  const u = new URL(link)
  assertEquals(u.origin + u.pathname, base)
  assertEquals(u.searchParams.get('name'), 'Ana Souza')
  assertEquals(u.searchParams.get('email'), 'ana@clinica.com')
  assertEquals(u.searchParams.get('attendeePhoneNumber'), '+5511987654321')
  assertEquals(linksNaoAutorizados(`Escolha aqui: ${link}`, link), [])
  assertEquals(linksNaoAutorizados('Escolha aqui: https://cal.com/outra-pessoa/30min', link).length, 1, 'outra página do mesmo site não passa')
})

Deno.test('linkPersonalizado: sem dados do lead devolve o link como está; endereço inválido não quebra', () => {
  assertEquals(linkPersonalizado('https://cal.com/morato/30min', {}), 'https://cal.com/morato/30min')
  assertEquals(linkPersonalizado('isso não é um link', { email: 'a@b.com' }), 'isso não é um link')
})
