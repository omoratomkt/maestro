// deno-lint-ignore-file no-explicit-any
import { assert, assertEquals } from 'jsr:@std/assert@1'
import { avisarDescadastro, avisarSemResposta, briefingEmTexto, chamarCrm, classificar, configCrm, consultarContatos, contatosDoProspect, drenarSaidaCrm, MAX_TENTATIVAS_CRM, montarLead, sincronizarLead, testarConexaoCrm } from './crm.ts'
import { comCrmSimulado, CONFIG_CRM_TESTE, criarCrmSimulado, OPCOES_CRM_TESTE } from './crm_simulador.ts'
import { memSb } from './mem_sb.ts'

const WS = 'ws1'
const prospect = (over: Record<string, any> = {}) => ({
  id: 'p1',
  workspace_id: WS,
  campanha_id: 'c1',
  nome_empresa: 'Clínica Sorriso',
  nome_contato: 'Ana Souza',
  whatsapp: '(11) 8765-4321',
  email: 'Ana@Sorriso.com.br',
  instagram_handle: '@clinicasorriso',
  linkedin_url: null,
  canal_principal: 'whatsapp',
  status: 'qualificado',
  fonte: 'google_places',
  ...over,
})
const lead = (over: Record<string, any> = {}) => ({
  id: 'l1',
  prospect_id: 'p1',
  briefing: { dor_principal: 'Agenda vazia', budget: 'R$ 2 mil', timeline: 'este mês', e_decisor: true, objecoes: ['preço'], sentimento: 'positivo', resumo_conversa: 'Quer atrair mais pacientes.', pontos_chave: ['usa Instagram'] },
  score_temperatura: 8,
  proximo_passo: 'Reunião de 30 minutos',
  status_reuniao: null,
  crm_webhook_enviado: false,
  ...over,
})
const seed = (extra: Record<string, any[]> = {}) => ({
  prospects: [prospect()],
  leads_qualificados: [lead()],
  campanhas: [{ id: 'c1', nome: 'Clínicas SP' }],
  prospect_estado: [{ prospect_id: 'p1', contexto_resumo: null }],
  integracoes: [{ workspace_id: WS, tipo: 'morato_crm', ativo: true, config: CONFIG_CRM_TESTE }],
  ...extra,
})
const crmOk = (categorias: Record<string, string> = {}) => criarCrmSimulado({ ...OPCOES_CRM_TESTE, categorias })

Deno.test('classificar: o que reenviar, o que dar por entregue, o que não adianta repetir', () => {
  assertEquals([200, 201, 0, 429, 500, 503, 400, 401, 409, 413, 422].map(classificar), ['ok', 'ok', 'reenviar', 'reenviar', 'reenviar', 'reenviar', 'rejeitado', 'rejeitado', 'rejeitado', 'rejeitado', 'rejeitado'])
})

Deno.test('contatosDoProspect: formas do contrato (telefone canônico, email minúsculo, @ sem arroba)', () => {
  assertEquals(contatosDoProspect(prospect()), [
    { canal: 'whatsapp', valor: '5511987654321' },
    { canal: 'email', valor: 'ana@sorriso.com.br' },
    { canal: 'instagram', valor: 'clinicasorriso' },
  ])
  assertEquals(contatosDoProspect(prospect({ whatsapp: null, email: null, instagram_handle: null })), [])
})

Deno.test('briefingEmTexto: texto corrido, com o segredo mascarado', () => {
  const chave = 'sk-' + 'ant-' + 'api03-EXEMPLOEXEMPLO' // montada em tempo de execução, nunca um valor real
  const t = briefingEmTexto({ dor_principal: 'Agenda vazia', e_decisor: false, objecoes: ['preço', 'prazo'], resumo_conversa: `Mandou a chave ${chave} por engano.` }, 'Reunião', ['Linha extra'])
  assert(t.includes('Dor principal: Agenda vazia'))
  assert(t.includes('Decisor: não confirmado'))
  assert(t.includes('Objeções: preço; prazo'))
  assert(t.includes('Próximo passo: Reunião'))
  assert(t.endsWith('Linha extra'))
  assert(!t.includes(chave), 'segredo não pode ir ao CRM')
})

Deno.test('chamarCrm: assinatura e horário valem; segredo errado ou relógio fora da janela são recusados; modo de teste não grava', async () => {
  const cfg = { base_url: CONFIG_CRM_TESTE.base_url, token: CONFIG_CRM_TESTE.token, assinatura_saida: CONFIG_CRM_TESTE.signing_secret_out }
  const crm = crmOk()
  const corpo = { id_externo: 'x', nome: 'N', email: 'a@b.com' }
  await comCrmSimulado(crm, async () => {
    assertEquals((await chamarCrm(cfg, 'maestro-lead', corpo)).status, 200)
    assertEquals((await chamarCrm({ ...cfg, assinatura_saida: 'outro' }, 'maestro-lead', corpo)).status, 401)
    assertEquals((await chamarCrm({ ...cfg, token: 'outro' }, 'maestro-lead', corpo)).status, 401)
    const t = await chamarCrm(cfg, 'maestro-lead', { id_externo: 'y', nome: 'N', email: 'a@b.com' }, { teste: true })
    assertEquals(t.corpo, { ok: true, teste: true })
  })
  assertEquals([...crm.leads.keys()], ['x'], 'o modo de teste não grava')
  const atrasado = criarCrmSimulado({ ...OPCOES_CRM_TESTE, agora: () => Math.floor(Date.now() / 1000) + 400 })
  await comCrmSimulado(atrasado, async () => assertEquals((await chamarCrm(cfg, 'maestro-lead', corpo)).status, 401))
})

Deno.test('configCrm: sem a integração, ou incompleta, não há CRM (e nada quebra)', async () => {
  assertEquals(await configCrm(memSb({ integracoes: [] }).sb, WS), null)
  assertEquals(await configCrm(memSb({ integracoes: [{ workspace_id: WS, tipo: 'morato_crm', ativo: true, config: { base_url: 'https://x' } }] }).sb, WS), null)
  assert(await configCrm(memSb(seed()).sb, WS))
})

Deno.test('consultarContatos: liberado, bloqueado, e CRM fora do ar ou recusando = indisponível (não se faz o primeiro contato)', async () => {
  const { sb } = memSb(seed())
  const p = prospect()
  assertEquals((await consultarContatos(memSb({ integracoes: [] }).sb, WS, p)).resultado, 'sem_crm')

  await comCrmSimulado(crmOk(), async () => assertEquals((await consultarContatos(sb, WS, p)).resultado, 'liberado'))
  await comCrmSimulado(crmOk({ 'whatsapp:5511987654321': 'cliente' }), async () => {
    const r: any = await consultarContatos(sb, WS, p)
    assertEquals([r.resultado, r.categoria], ['bloqueado', 'cliente'])
  })
  // um dos contatos basta para bloquear
  await comCrmSimulado(crmOk({ 'email:ana@sorriso.com.br': 'descadastrado' }), async () => assertEquals(((await consultarContatos(sb, WS, p)) as any).categoria, 'descadastrado'))
  await comCrmSimulado(criarCrmSimulado({ ...OPCOES_CRM_TESTE, indisponivel: true }), async () => assertEquals((await consultarContatos(sb, WS, p)).resultado, 'indisponivel'))
  await comCrmSimulado(criarCrmSimulado({ ...OPCOES_CRM_TESTE, segredo: 'trocado' }), async () => {
    const r: any = await consultarContatos(sb, WS, p)
    assertEquals([r.resultado, r.autenticacao], ['indisponivel', true])
  })
})

Deno.test('montarLead: contrato do maestro-lead, com a reunião do Cal.com', async () => {
  const { sb } = memSb(seed({ leads_qualificados: [lead({ status_reuniao: 'agendada', calcom_booking_id: 'cal-1', reuniao_em: '2026-11-10T17:00:00Z' })] }))
  const c = await montarLead(sb, 'p1', 'reuniao', { reuniao: 'alterada' })
  assertEquals(c.id_externo, 'p1')
  assertEquals(c.nome, 'Ana Souza')
  assertEquals([c.telefone, c.email, c.instagram, c.canal_principal], ['5511987654321', 'ana@sorriso.com.br', '@clinicasorriso', 'whatsapp'])
  assertEquals([c.campanha, c.temperatura, c.motivo], ['Clínicas SP', 8, 'reuniao'])
  assertEquals(c.reuniao, { id_cal: 'cal-1', inicio: '2026-11-10T17:00:00.000Z', status: 'alterada' })
  assert(c.briefing.includes('Dor principal: Agenda vazia'))
  assert(!('conta_id' in c), 'o Maestro nunca manda conta_id')
})

Deno.test('montarLead: lead por email, sem telefone nem WhatsApp, é aceito (qualquer canal)', async () => {
  const { sb } = memSb(seed({ prospects: [prospect({ whatsapp: null, instagram_handle: null, canal_principal: 'email' })] }))
  const c = await montarLead(sb, 'p1')
  assertEquals([c.canal_principal, c.email, 'telefone' in c], ['email', 'ana@sorriso.com.br', false])
})

Deno.test('montarLead: sem lead qualificado ou sem nenhum contato, não há o que enviar', async () => {
  assertEquals(await montarLead(memSb(seed({ leads_qualificados: [] })).sb, 'p1'), null)
  assertEquals(await montarLead(memSb(seed({ prospects: [prospect({ whatsapp: null, email: null, instagram_handle: null })] })).sb, 'p1'), null)
})

Deno.test('sincronizarLead: entrega ao CRM, marca o envio e guarda o id do lead no CRM', async () => {
  const { sb, db } = memSb(seed())
  const crm = crmOk()
  const r = await comCrmSimulado(crm, () => sincronizarLead(sb, 'p1', 'qualificado'))
  assertEquals(r, 'CRM: enviado')
  assertEquals(crm.leads.get('p1').motivo, 'qualificado')
  assertEquals(db.crm_sincronizacao[0].status, 'enviado')
  assertEquals(db.leads_qualificados[0].crm_webhook_enviado, true)
  assertEquals(db.leads_qualificados[0].crm_lead_id, 'lead-p1')
})

Deno.test('sincronizarLead: o mesmo estado não é enviado duas vezes (idempotente), uma mudança é', async () => {
  const { sb, db } = memSb(seed())
  const crm = crmOk()
  await comCrmSimulado(crm, async () => {
    await sincronizarLead(sb, 'p1', 'qualificado')
    assertEquals(await sincronizarLead(sb, 'p1', 'qualificado'), 'sem mudança desde o último envio')
    db.leads_qualificados[0].proximo_passo = 'Outro passo'
    assertEquals(await sincronizarLead(sb, 'p1', 'qualificado'), 'CRM: enviado')
  })
  assertEquals(crm.chamadas.filter((c) => c.funcao === 'maestro-lead').length, 2)
  assertEquals(db.crm_sincronizacao.length, 1, 'uma linha por lead')
})

Deno.test('sincronizarLead: CRM fora do ar fica na fila e sai quando ele volta; nada se perde', async () => {
  const { sb, db } = memSb(seed())
  const fora = criarCrmSimulado({ ...OPCOES_CRM_TESTE, indisponivel: true })
  assertEquals(await comCrmSimulado(fora, () => sincronizarLead(sb, 'p1', 'qualificado')), 'CRM: reenviar')
  assertEquals([db.crm_sincronizacao[0].status, db.crm_sincronizacao[0].tentativas], ['erro', 1])
  assertEquals(db.leads_qualificados[0].crm_webhook_enviado, false)

  // ainda não é hora: nada é tentado
  const crm = crmOk()
  assertEquals((await comCrmSimulado(crm, () => drenarSaidaCrm(sb))).tentados, 0)
  // chegou a hora e o CRM voltou
  db.crm_sincronizacao[0].proxima_tentativa_em = new Date(Date.now() - 1000).toISOString()
  const rel = await comCrmSimulado(crm, () => drenarSaidaCrm(sb))
  assertEquals([rel.tentados, rel.enviados], [1, 1])
  assertEquals(db.crm_sincronizacao[0].status, 'enviado')
  assertEquals(crm.leads.size, 1)
})

Deno.test('sincronizarLead: com duas mudanças na fila vale o motivo que mais exige atenção da equipe', async () => {
  const { sb, db } = memSb(seed())
  const fora = criarCrmSimulado({ ...OPCOES_CRM_TESTE, indisponivel: true })
  await comCrmSimulado(fora, async () => {
    await sincronizarLead(sb, 'p1', 'qualificado')
    db.leads_qualificados[0].proximo_passo = 'Mudou'
    await sincronizarLead(sb, 'p1', 'objecao') // chega depois, mas pesa menos
  })
  assertEquals(db.crm_sincronizacao[0].payload.motivo, 'qualificado')
  assert(db.crm_sincronizacao[0].payload.briefing.includes('Mudou'), 'o conteúdo é o mais novo')
})

Deno.test('sincronizarLead: o CRM recusar (409 cliente) não repete e fica registrado', async () => {
  const { sb, db } = memSb(seed())
  const crm = crmOk({ 'whatsapp:5511987654321': 'cliente' })
  assertEquals(await comCrmSimulado(crm, () => sincronizarLead(sb, 'p1', 'qualificado')), 'CRM: rejeitado')
  assertEquals(db.crm_sincronizacao[0].status, 'rejeitado')
  assert(db.crm_sincronizacao[0].erro.includes('409'))
  assertEquals((await comCrmSimulado(crm, () => drenarSaidaCrm(sb))).tentados, 0, 'rejeitado não volta para a fila')
})

Deno.test('sincronizarLead: autenticação recusada (401) não repete', async () => {
  const { sb, db } = memSb(seed())
  const crm = criarCrmSimulado({ ...OPCOES_CRM_TESTE, segredo: 'trocado' })
  assertEquals(await comCrmSimulado(crm, () => sincronizarLead(sb, 'p1', 'qualificado')), 'CRM: rejeitado')
  assert(db.crm_sincronizacao[0].erro.includes('401'))
})

Deno.test('sincronizarLead: esgotadas as tentativas vira rejeitado', async () => {
  const { sb, db } = memSb(seed())
  const fora = criarCrmSimulado({ ...OPCOES_CRM_TESTE, indisponivel: true })
  await comCrmSimulado(fora, () => sincronizarLead(sb, 'p1', 'qualificado'))
  db.crm_sincronizacao[0].tentativas = MAX_TENTATIVAS_CRM - 1
  db.crm_sincronizacao[0].proxima_tentativa_em = new Date(Date.now() - 1000).toISOString()
  await comCrmSimulado(fora, () => drenarSaidaCrm(sb))
  assertEquals(db.crm_sincronizacao[0].status, 'rejeitado')
})

Deno.test('sincronizarLead: sem CRM configurado, em demonstração ou antes de virar lead, nada acontece', async () => {
  assertEquals(await sincronizarLead(memSb(seed({ integracoes: [] })).sb, 'p1', 'qualificado'), 'sem CRM configurado')
  assertEquals(await sincronizarLead(memSb(seed({ prospects: [prospect({ fonte: 'demo' })] })).sb, 'p1', 'qualificado'), 'demo: nada é enviado ao CRM')
  assertEquals(await sincronizarLead(memSb(seed({ leads_qualificados: [] })).sb, 'p1', 'qualificado'), 'ainda não é lead, ou sem contato')
})

Deno.test('avisarDescadastro: cada contato do prospect é avisado, uma vez, mesmo sem ser lead', async () => {
  const { sb, db } = memSb(seed({ leads_qualificados: [] }))
  const crm = crmOk()
  await comCrmSimulado(crm, async () => {
    assertEquals(await avisarDescadastro(sb, prospect(), 'Pediu para sair'), 'CRM: 3 descadastro(s) enviado(s)')
    assertEquals(await avisarDescadastro(sb, prospect(), 'Pediu para sair'), 'CRM: 0 descadastro(s) enviado(s)')
  })
  assertEquals(crm.descadastrados.map((d) => `${d.contato.canal}:${d.contato.valor}`).sort(), ['email:ana@sorriso.com.br', 'instagram:clinicasorriso', 'whatsapp:5511987654321'])
  assertEquals(db.crm_sincronizacao.length, 3)
})

Deno.test('avisarDescadastro: o CRM fora do ar não perde o pedido; sai depois', async () => {
  const { sb, db } = memSb(seed({ leads_qualificados: [] }))
  await comCrmSimulado(criarCrmSimulado({ ...OPCOES_CRM_TESTE, indisponivel: true }), () => avisarDescadastro(sb, prospect(), 'Pediu para sair'))
  assertEquals(db.crm_sincronizacao.map((l: any) => l.status), ['erro', 'erro', 'erro'])
  for (const l of db.crm_sincronizacao) l.proxima_tentativa_em = new Date(Date.now() - 1000).toISOString()
  const crm = crmOk()
  const rel = await comCrmSimulado(crm, () => drenarSaidaCrm(sb))
  assertEquals(rel.enviados, 3)
  assertEquals(crm.descadastrados.length, 3)
})

Deno.test('avisarSemResposta: lead parado há 7 dias é avisado uma vez só por silêncio', async () => {
  const velho = new Date(Date.now() - 8 * 24 * 3600e3).toISOString()
  const { sb, db } = memSb(seed({ prospects: [prospect({ ultima_interacao_em: velho })], leads_qualificados: [lead({ crm_webhook_enviado: true, crm_sem_resposta_em: null })] }))
  const crm = crmOk()
  await comCrmSimulado(crm, async () => {
    assertEquals(await avisarSemResposta(sb), 1)
    assertEquals(await avisarSemResposta(sb), 0, 'só uma vez por silêncio')
  })
  assertEquals(crm.leads.get('p1').motivo, 'sem_resposta')
  assert(db.leads_qualificados[0].crm_sem_resposta_em)
})

Deno.test('avisarSemResposta: lead recente, ou perdido/fechado, não é avisado', async () => {
  const recente = new Date(Date.now() - 2 * 24 * 3600e3).toISOString()
  const velho = new Date(Date.now() - 8 * 24 * 3600e3).toISOString()
  assertEquals(await avisarSemResposta(memSb(seed({ prospects: [prospect({ ultima_interacao_em: recente })], leads_qualificados: [lead({ crm_webhook_enviado: true })] })).sb), 0)
  assertEquals(await avisarSemResposta(memSb(seed({ prospects: [prospect({ ultima_interacao_em: velho, status: 'perdido' })], leads_qualificados: [lead({ crm_webhook_enviado: true })] })).sb), 0)
})

Deno.test('testarConexaoCrm: confirma a conexão sem criar lead; explica o erro quando falha', async () => {
  const { sb } = memSb(seed())
  const crm = crmOk()
  assertEquals((await comCrmSimulado(crm, () => testarConexaoCrm(sb, WS))).ok, true)
  assertEquals(crm.leads.size, 0)
  const errado = await comCrmSimulado(criarCrmSimulado({ ...OPCOES_CRM_TESTE, segredo: 'trocado' }), () => testarConexaoCrm(sb, WS))
  assert(!errado.ok && errado.detalhe.includes('autenticação'))
  assertEquals((await testarConexaoCrm(memSb({ integracoes: [] }).sb, WS)).ok, false)
})
