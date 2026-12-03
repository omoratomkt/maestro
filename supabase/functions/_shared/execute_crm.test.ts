// deno-lint-ignore-file no-explicit-any
// Envio com a consulta ao CRM antes do PRIMEIRO contato (contrato com o CRM): liberado, bloqueado, CRM fora do ar, conversa em andamento.
import { assert, assertEquals } from 'jsr:@std/assert@1'
import { CONFIG_CRM_TESTE, criarCrmSimulado, OPCOES_CRM_TESTE } from './crm_simulador.ts'
import { ERRO_CRM, executeAction } from './execute.ts'
import { memSb } from './mem_sb.ts'

const RELOGIO = new Date('2026-11-03T13:00:00Z') // terça-feira, 10h em Brasília
let n = 0

function cenario(over: Record<string, any[]> = {}, opcoes: { prospect?: Record<string, any>; comCrm?: boolean; horasNaFila?: number } = {}) {
  const ws = `ws-exec-${++n}` // a lista de supressão é guardada em memória por workspace: um por teste
  const dados = memSb({
    fila_acoes: [{ id: 'f1', workspace_id: ws, prospect_id: 'p1', campanha_id: 'c1', canal: 'whatsapp', mensagem: 'Oi!', mensagem_editada: null, tipo: 'primeira_mensagem', status: 'aprovada', executada_em: null, erro_execucao: null, criado_em: new Date(RELOGIO.getTime() - (opcoes.horasNaFila ?? 1) * 3600e3).toISOString() }],
    prospects: [{ id: 'p1', workspace_id: ws, campanha_id: 'c1', fonte: 'google_places', status: 'novo', nome_empresa: 'Clínica', nome_contato: 'Ana', whatsapp: '(11) 98765-4321', email: null, instagram_handle: null, linkedin_url: null, ...opcoes.prospect }],
    campanhas: [{ id: 'c1', canais: ['whatsapp_evolution'] }],
    supressoes: [],
    prospect_interacoes: [],
    prospect_estado: [{ prospect_id: 'p1', pausa_humano: false }],
    notificacoes_log: [],
    integracoes: [
      { workspace_id: ws, tipo: 'whatsapp_evolution', ativo: true, config: { base_url: 'https://evolution.exemplo.invalid', instance: 'inst', api_key: 'chave-de-teste' } },
      { workspace_id: ws, tipo: 'notificacoes_email', ativo: true, config: { api_key: 'chave-de-teste', remetente: 'Maestro <a@b.com>', destinatarios: 'op@b.com' } },
      ...(opcoes.comCrm === false ? [] : [{ workspace_id: ws, tipo: 'morato_crm', ativo: true, config: CONFIG_CRM_TESTE }]),
    ],
    ...over,
  })
  return { ...dados, ws }
}

/** Troca o fetch: o CRM vira o simulador, a Evolution responde que enviou e o resto (Resend) responde 200. */
async function comRede<T>(crm: ReturnType<typeof criarCrmSimulado>, fn: (evolution: { envios: number }) => Promise<T>): Promise<T> {
  const original = globalThis.fetch
  const evolution = { envios: 0 }
  globalThis.fetch = (async (url: any, init: any) => {
    const u = String(url)
    if (u.includes('crm.exemplo.invalid')) return await crm.fetch(url, init)
    if (u.includes('evolution.exemplo.invalid')) {
      evolution.envios++
      return new Response(JSON.stringify({ key: { id: 'wamid1', remoteJid: '5511987654321@s.whatsapp.net' } }), { status: 200 })
    }
    return new Response('{}', { status: 200 })
  }) as typeof fetch
  try {
    return await fn(evolution)
  } finally {
    globalThis.fetch = original
  }
}
const crmOk = (categorias: Record<string, string> = {}) => criarCrmSimulado({ ...OPCOES_CRM_TESTE, categorias })

Deno.test('primeiro contato: o CRM confirma e a mensagem sai; o CRM foi perguntado pelo telefone canônico', async () => {
  const { sb, db } = cenario()
  const crm = crmOk()
  const r = await comRede(crm, async (ev) => ({ r: await executeAction(sb, 'f1', RELOGIO), ev }))
  assertEquals(r.r.ok, true)
  assertEquals(r.ev.envios, 1)
  const consultas = crm.chamadas.filter((c) => c.funcao === 'contato-conhecido')
  assertEquals(consultas.length, 1)
  assertEquals(consultas[0].corpo.contatos, [{ canal: 'whatsapp', valor: '5511987654321' }])
  assertEquals(db.prospect_interacoes.length, 1)
})

Deno.test('primeiro contato: contato que é cliente do CRM não recebe nada, a ação é cancelada e o prospect sai da fila', async () => {
  const { sb, db } = cenario()
  const crm = crmOk({ 'whatsapp:5511987654321': 'cliente' })
  const { r, ev } = await comRede(crm, async (ev) => ({ r: await executeAction(sb, 'f1', RELOGIO), ev }))
  assertEquals(r.ok, false)
  assert(r.detalhe.includes('cliente'), r.detalhe)
  assertEquals(ev.envios, 0)
  assertEquals(db.fila_acoes[0].status, 'cancelada')
  assertEquals(db.prospects[0].status, 'descartado')
  assertEquals(db.prospect_estado[0].proxima_acao_em, null)
  assertEquals(db.prospect_interacoes.length, 0)
})

Deno.test('primeiro contato: descadastrado no CRM entra também na lista de supressão do Maestro', async () => {
  const { sb, db } = cenario()
  await comRede(crmOk({ 'whatsapp:5511987654321': 'descadastrado' }), () => executeAction(sb, 'f1', RELOGIO))
  assert(db.supressoes.some((s: any) => s.tipo === 'whatsapp'), 'deve ficar na lista de supressão')
})

Deno.test('primeiro contato: CRM fora do ar = não envia, sem erro, e a ação segue aprovada para o próximo ciclo', async () => {
  const { sb, db } = cenario()
  const fora = criarCrmSimulado({ ...OPCOES_CRM_TESTE, indisponivel: true })
  const { r, ev } = await comRede(fora, async (ev) => ({ r: await executeAction(sb, 'f1', RELOGIO), ev }))
  assertEquals(r.ok, false)
  assert(r.detalhe.startsWith(ERRO_CRM), r.detalhe)
  assertEquals(ev.envios, 0)
  assertEquals([db.fila_acoes[0].status, db.fila_acoes[0].executada_em, db.fila_acoes[0].erro_execucao], ['aprovada', null, null])
  assertEquals(db.notificacoes_log.length, 0, 'com pouco tempo de espera ainda não incomoda o operador')
  // o CRM volta: o mesmo envio sai
  const volta = await comRede(crmOk(), () => executeAction(sb, 'f1', RELOGIO))
  assertEquals(volta.ok, true)
})

Deno.test('primeiro contato: CRM fora do ar por horas avisa o operador (uma vez por dia)', async () => {
  const { sb, db } = cenario({}, { horasNaFila: 5 })
  const fora = criarCrmSimulado({ ...OPCOES_CRM_TESTE, indisponivel: true })
  await comRede(fora, async () => {
    await executeAction(sb, 'f1', RELOGIO)
    await executeAction(sb, 'f1', RELOGIO)
  })
  assertEquals(db.notificacoes_log.map((x: any) => x.tipo), ['crm_indisponivel'])
})

Deno.test('primeiro contato: autenticação recusada pelo CRM avisa na hora (configuração errada)', async () => {
  const { sb, db } = cenario()
  await comRede(criarCrmSimulado({ ...OPCOES_CRM_TESTE, segredo: 'trocado' }), () => executeAction(sb, 'f1', RELOGIO))
  assertEquals(db.notificacoes_log.map((x: any) => x.tipo), ['crm_indisponivel'])
})

Deno.test('conversa em andamento: não pergunta ao CRM, mesmo com ele fora do ar', async () => {
  const { sb } = cenario({ prospect_interacoes: [{ id: 'i0', prospect_id: 'p1', canal: 'whatsapp', direcao: 'out', conteudo: 'Oi', enviado_em: '2026-11-02T12:00:00Z' }] })
  const fora = criarCrmSimulado({ ...OPCOES_CRM_TESTE, indisponivel: true })
  const { r } = await comRede(fora, async (ev) => ({ r: await executeAction(sb, 'f1', RELOGIO), ev }))
  assertEquals(r.ok, true)
  assertEquals(fora.chamadas.length, 0)
})

Deno.test('sem CRM configurado, ou em demonstração, o envio segue sem consulta', async () => {
  const semCrm = cenario({}, { comCrm: false })
  const crm = crmOk()
  assertEquals((await comRede(crm, () => executeAction(semCrm.sb, 'f1', RELOGIO))).ok, true)
  const demo = cenario({}, { prospect: { fonte: 'demo' } })
  assertEquals((await comRede(crm, () => executeAction(demo.sb, 'f1', RELOGIO))).ok, true)
  assertEquals(crm.chamadas.length, 0)
})

Deno.test('depois do envio: agenda o próximo passo do agente, exceto lead perdido ou conversa com uma pessoa', async () => {
  const normal = cenario()
  await comRede(crmOk(), () => executeAction(normal.sb, 'f1', RELOGIO))
  assert(normal.db.prospect_estado[0].proxima_acao_em, 'agente volta a olhar depois')

  const perdido = cenario({}, { prospect: { status: 'perdido' } })
  await comRede(crmOk(), () => executeAction(perdido.sb, 'f1', RELOGIO))
  assertEquals(perdido.db.prospect_estado[0].proxima_acao_em, null)
  assertEquals(perdido.db.prospects[0].status, 'perdido', 'continua perdido')

  const comPessoa = cenario({ prospect_estado: [{ prospect_id: 'p1', pausa_humano: true }] })
  await comRede(crmOk(), () => executeAction(comPessoa.sb, 'f1', RELOGIO))
  assertEquals(comPessoa.db.prospect_estado[0].proxima_acao_em, null)
})
