// deno-lint-ignore-file no-explicit-any
import { assert, assertEquals, assertRejects } from 'jsr:@std/assert@1'
import { executarEvento, reprocessarEventos } from './eventos.ts'
import { CONFIG_CRM_TESTE } from './crm_simulador.ts'
import { memSb } from './mem_sb.ts'
import { processarEvento } from './processadores.ts'
import { destinoDoEvento, emConversaComOMaestro, FalhaRelay, repassarAoCrm, urlDoRelay } from './relay.ts'

const URL_IARA = 'https://crm.exemplo.invalid/functions/v1/iara-webhook?t=token-da-iara-de-teste'
let n = 0

function cenario(prospects: Record<string, any>[] = [], interacoes: Record<string, any>[] = [], comRelay = true) {
  const ws = `ws-relay-${++n}`
  return {
    ws,
    ...memSb({
      prospects: prospects.map((p) => ({ workspace_id: ws, ...p })),
      prospect_interacoes: interacoes,
      eventos_recebidos: [],
      integracoes: [{ workspace_id: ws, tipo: 'morato_crm', ativo: true, config: comRelay ? { ...CONFIG_CRM_TESTE, iara_url_secret: URL_IARA } : CONFIG_CRM_TESTE }],
    }),
  }
}
// prospect do Maestro com conversa (mensagem nossa enviada) e prospects sem conversa
const conversando = { id: 'p1', status: 'engajado', whatsapp: '(11) 8765-4321', whatsapp_normalizado: '5511987654321' }
const enviada = { id: 'i1', prospect_id: 'p1', direcao: 'out', metadata: { message_id: 'MSG-NOSSA' } }

const upsert = (numero: string, fromMe = false, id = 'X1') => ({ event: 'messages.upsert', instance: 'inst', data: { key: { remoteJid: `${numero}@s.whatsapp.net`, fromMe, id }, message: { conversation: 'oi' } } })

Deno.test('urlDoRelay: só vale com a integração do CRM e o endereço da Iara em https', async () => {
  const c = cenario([], [], true)
  assertEquals(await urlDoRelay(c.sb, c.ws), URL_IARA)
  const sem = cenario([], [], false)
  assertEquals(await urlDoRelay(sem.sb, sem.ws), null)
  assertEquals(await urlDoRelay(memSb({ integracoes: [] }).sb, 'x'), null)
})

Deno.test('conversa do Maestro: precisa de mensagem nossa enviada e de status diferente de convertido', async () => {
  const a = cenario([conversando], [enviada])
  assertEquals(await emConversaComOMaestro(a.sb, a.ws, '5511987654321'), true)
  const semConversa = cenario([conversando], [])
  assertEquals(await emConversaComOMaestro(semConversa.sb, semConversa.ws, '5511987654321'), false, 'só captado, nunca contatado: não é conversa do Maestro')
  const fechado = cenario([{ ...conversando, status: 'convertido' }], [enviada])
  assertEquals(await emConversaComOMaestro(fechado.sb, fechado.ws, '5511987654321'), false, 'fechado sai do Maestro')
  for (const status of ['perdido', 'descartado']) {
    const c = cenario([{ ...conversando, status }], [enviada])
    assertEquals(await emConversaComOMaestro(c.sb, c.ws, '5511987654321'), true, `${status} continua do Maestro`)
  }
  const outraCidade = cenario([conversando], [enviada])
  assertEquals(await emConversaComOMaestro(outraCidade.sb, outraCidade.ws, '5521987654321'), false, 'mesmo final em outra cidade é outra pessoa')
})

Deno.test('destinoDoEvento: o que é do Maestro fica, o resto vai ao CRM', async () => {
  const { sb, ws } = cenario([conversando], [enviada])
  assertEquals(await destinoDoEvento(sb, ws, upsert('5511987654321')), 'maestro', 'mensagem de lead do Maestro')
  assertEquals(await destinoDoEvento(sb, ws, upsert('551187654321')), 'maestro', 'mesmo número sem o 9º dígito')
  assertEquals(await destinoDoEvento(sb, ws, upsert('5511987654321', true)), 'maestro', 'mensagem enviada por nós para lead do Maestro')
  assertEquals(await destinoDoEvento(sb, ws, upsert('5511911112222')), 'crm', 'número desconhecido')
  assertEquals(await destinoDoEvento(sb, ws, upsert('5511911112222', true)), 'crm', 'Arthur respondendo um cliente pelo celular')
  assertEquals(await destinoDoEvento(sb, ws, { event: 'messages.upsert', data: { key: { remoteJid: '120363@g.us', id: 'G' }, message: { conversation: 'x' } } }), 'crm', 'grupo')
  assertEquals(await destinoDoEvento(sb, ws, { event: 'connection.update', data: { state: 'open' } }), 'crm', 'conexão')
  assertEquals(await destinoDoEvento(sb, ws, { event: 'qrcode.updated', data: { qrcode: {} } }), 'crm')
  assertEquals(await destinoDoEvento(sb, ws, { event: 'messages.upsert' }), 'crm', 'sem itens')
})

Deno.test('destinoDoEvento: status de entrega vai para quem enviou a mensagem', async () => {
  const { sb, ws } = cenario([conversando], [enviada])
  assertEquals(await destinoDoEvento(sb, ws, { event: 'messages.update', data: { keyId: 'MSG-NOSSA', status: 'READ', remoteJid: '5511911112222@s.whatsapp.net' } }), 'maestro')
  assertEquals(await destinoDoEvento(sb, ws, { event: 'messages.update', data: { keyId: 'MSG-DO-CRM', status: 'READ', remoteJid: '5511911112222@s.whatsapp.net' } }), 'crm')
})

Deno.test('destinoDoEvento: vários itens de donos diferentes viram "misto"', async () => {
  const { sb, ws } = cenario([conversando], [enviada])
  const misto = { event: 'messages.upsert', data: [upsert('5511987654321').data, upsert('5511911112222').data] }
  assertEquals(await destinoDoEvento(sb, ws, misto), 'misto')
})

Deno.test('repassarAoCrm: manda o corpo EXATAMENTE como veio, para o endereço da Iara; falha vira FalhaRelay', async () => {
  const original = globalThis.fetch
  const corpo = '{"event":"connection.update", "instance":"inst" ,"data":{"state":"open"}}' // espaços estranhos de propósito: não pode ser reserializado
  let visto: { url: string; body: string; metodo: string } | null = null
  try {
    globalThis.fetch = (async (url: any, init: any) => {
      visto = { url: String(url), body: init.body, metodo: init.method }
      return new Response('{}', { status: 200 })
    }) as typeof fetch
    assertEquals(await repassarAoCrm(URL_IARA, corpo), 'repassado_ao_crm')
    assertEquals(visto, { url: URL_IARA, body: corpo, metodo: 'POST' })

    globalThis.fetch = (async () => new Response('erro', { status: 503 })) as typeof fetch
    await assertRejects(() => repassarAoCrm(URL_IARA, corpo), FalhaRelay, '503')
    globalThis.fetch = (async () => {
      throw new TypeError('rede')
    }) as typeof fetch
    await assertRejects(() => repassarAoCrm(URL_IARA, corpo), FalhaRelay)
  } finally {
    globalThis.fetch = original
  }
})

Deno.test('processarEvento (WhatsApp): evento do CRM é repassado e nada é tratado pelo Maestro', async () => {
  const { sb, ws, chamadas } = cenario([conversando], [enviada])
  const original = globalThis.fetch
  const enviados: string[] = []
  try {
    globalThis.fetch = (async (_u: any, init: any) => (enviados.push(init.body), new Response('{}', { status: 200 }))) as typeof fetch
    const corpo = JSON.stringify(upsert('5511911112222'))
    assertEquals(await processarEvento(sb, ws, 'whatsapp', corpo), 'repassado_ao_crm')
    assertEquals(enviados, [corpo])
    assert(!chamadas.some((c) => c.tabela === 'prospect_interacoes' && c.op === 'insert'), 'o Maestro não registra conversa que não é dele')
  } finally {
    globalThis.fetch = original
  }
})

Deno.test('processarEvento (WhatsApp): conversa do Maestro continua com o Maestro e nada vai ao CRM', async () => {
  const { sb, ws } = cenario([conversando], [enviada])
  const original = globalThis.fetch
  let chamouFetch = false
  try {
    globalThis.fetch = (async () => ((chamouFetch = true), new Response('{}', { status: 200 }))) as typeof fetch
    const r = await processarEvento(sb, ws, 'whatsapp', JSON.stringify(upsert('5511987654321', true)))
    assert(r.includes('ignoradas=1'), r) // mensagem enviada por nós: o Maestro só ignora
    assertEquals(chamouFetch, false)
  } finally {
    globalThis.fetch = original
  }
})

Deno.test('processarEvento (WhatsApp): sem relay configurado, tudo segue como antes (desconhecido é descartado)', async () => {
  const { sb, ws } = cenario([], [], false)
  const original = globalThis.fetch
  let chamouFetch = false
  try {
    globalThis.fetch = (async () => ((chamouFetch = true), new Response('{}', { status: 200 }))) as typeof fetch
    const r = await processarEvento(sb, ws, 'whatsapp', JSON.stringify(upsert('5511911112222')))
    assert(r.includes('sem_prospect=1'), r)
    assertEquals(chamouFetch, false)
  } finally {
    globalThis.fetch = original
  }
})

Deno.test('relay com o CRM fora do ar: o evento fica na fila com espera de no máximo 1 hora e mais tentativas que o normal', async () => {
  const { sb, ws, db } = cenario([], [])
  db.eventos_recebidos.push({ id: 'e1', workspace_id: ws, canal: 'whatsapp', corpo_bruto: JSON.stringify({ event: 'connection.update', data: { state: 'open' } }), status: 'pendente', tentativas: 0, proxima_tentativa_em: '2026-11-03T10:00:00Z', max_tentativas: 5 })
  const original = globalThis.fetch
  try {
    globalThis.fetch = (async () => new Response('x', { status: 503 })) as typeof fetch
    const ev = { id: 'e1', workspace_id: ws, canal: 'whatsapp' as const, corpo_bruto: db.eventos_recebidos[0].corpo_bruto, tentativas: 0 }
    assertEquals(await executarEvento(sb, ev), 'erro')
    let linha = db.eventos_recebidos[0]
    assertEquals([linha.status, linha.tentativas, linha.max_tentativas], ['erro', 1, 100])
    assert(linha.corpo_bruto, 'o corpo continua guardado até a entrega')
    // muitas falhas depois: a espera nunca passa de 1 hora
    const antes = Date.now()
    assertEquals(await executarEvento(sb, { ...ev, tentativas: 20, max_tentativas: 100 }), 'erro')
    linha = db.eventos_recebidos[0]
    assert(new Date(linha.proxima_tentativa_em).getTime() - antes <= 60 * 60e3 + 5000)
    // o CRM volta: a próxima rodada entrega e apaga o corpo
    globalThis.fetch = (async () => new Response('{}', { status: 200 })) as typeof fetch
    linha.proxima_tentativa_em = new Date(Date.now() - 1000).toISOString()
    const rel = await reprocessarEventos(sb)
    assertEquals(rel.processados, 1)
    assertEquals([db.eventos_recebidos[0].status, db.eventos_recebidos[0].corpo_bruto, db.eventos_recebidos[0].resultado], ['processado', null, 'repassado_ao_crm'])
  } finally {
    globalThis.fetch = original
  }
})

Deno.test('relay: depois de muitas tentativas o evento falha e o operador é avisado', async () => {
  const { sb, ws, db } = cenario([], [])
  const original = globalThis.fetch
  try {
    globalThis.fetch = (async () => new Response('x', { status: 503 })) as typeof fetch
    db.eventos_recebidos.push({ id: 'e1', workspace_id: ws, canal: 'whatsapp', corpo_bruto: JSON.stringify({ event: 'connection.update', data: {} }), status: 'erro', tentativas: 99, max_tentativas: 100 })
    const r = await executarEvento(sb, { id: 'e1', workspace_id: ws, canal: 'whatsapp', corpo_bruto: db.eventos_recebidos[0].corpo_bruto, tentativas: 99, max_tentativas: 100 })
    assertEquals(r, 'erro') // a 99ª → 100ª tentativa, ainda é erro: tentativas = max(99,1) = 99 < 100
    assertEquals(await executarEvento(sb, { id: 'e1', workspace_id: ws, canal: 'whatsapp', corpo_bruto: db.eventos_recebidos[0].corpo_bruto, tentativas: 100, max_tentativas: 100 }), 'falhou')
    assertEquals(db.eventos_recebidos[0].status, 'falhou')
  } finally {
    globalThis.fetch = original
  }
})
