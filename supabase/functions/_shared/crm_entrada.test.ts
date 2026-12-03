// deno-lint-ignore-file no-explicit-any
import { assert, assertEquals } from 'jsr:@std/assert@1'
import { aplicarAviso, assinaturaValida, localizarProspect } from './crm_entrada.ts'
import { CONFIG_CRM_TESTE } from './crm_simulador.ts'
import { hmacHex } from './hmac.ts'
import { memSb } from './mem_sb.ts'

let n = 0
const P = '11111111-1111-4111-8111-111111111111'

function cenario(prospect: Record<string, any> = {}, extra: Record<string, any[]> = {}) {
  const ws = `ws-crm-${++n}`
  return {
    ws,
    ...memSb({
      prospects: [{ id: P, workspace_id: ws, status: 'qualificado', nome_empresa: 'Clínica', whatsapp: '(11) 8765-4321', whatsapp_normalizado: '5511987654321' /* o gatilho do banco preenche */, email: 'Ana@Clinica.com', instagram_handle: 'clinica', linkedin_url: null, ...prospect }],
      fila_acoes: [{ id: 'f1', prospect_id: P, status: 'pendente' }, { id: 'f2', prospect_id: P, status: 'aprovada' }, { id: 'f3', prospect_id: P, status: 'executada' }],
      prospect_estado: [{ prospect_id: P, aguardando: 'resposta', proxima_acao_em: '2026-11-10T12:00:00Z' }],
      leads_qualificados: [{ id: 'l1', prospect_id: P }],
      supressoes: [],
      crm_sincronizacao: [],
      integracoes: [{ workspace_id: ws, tipo: 'morato_crm', ativo: true, config: CONFIG_CRM_TESTE }],
      ...extra,
    }),
  }
}

Deno.test('assinaturaValida: aceita a assinatura certa dentro da janela e recusa o resto', async () => {
  const segredo = 'segredo-de-teste'
  const corpo = '{"tipo":"fechado"}'
  const agora = 1_800_000_000
  const ts = String(agora)
  const boa = await hmacHex(segredo, `${ts}.${corpo}`)
  assertEquals(await assinaturaValida(segredo, ts, boa, corpo, agora), true)
  assertEquals(await assinaturaValida(segredo, ts, boa.toUpperCase(), corpo, agora), true, 'hex maiúsculo também')
  assertEquals(await assinaturaValida(segredo, ts, boa, corpo + ' ', agora), false, 'corpo alterado')
  assertEquals(await assinaturaValida('outro', ts, boa, corpo, agora), false, 'segredo errado')
  assertEquals(await assinaturaValida(segredo, ts, boa, corpo, agora + 301), false, 'horário velho demais')
  assertEquals(await assinaturaValida(segredo, ts, boa, corpo, agora - 301), false, 'horário no futuro')
  assertEquals(await assinaturaValida(segredo, ts, boa, corpo, agora + 299), true, 'ainda dentro dos 5 minutos')
  assertEquals(await assinaturaValida(undefined, ts, boa, corpo, agora), false, 'sem segredo configurado nada passa')
  assertEquals(await assinaturaValida(segredo, null, boa, corpo, agora), false)
  assertEquals(await assinaturaValida(segredo, ts, null, corpo, agora), false)
  assertEquals(await assinaturaValida(segredo, 'abc', boa, corpo, agora), false)
})

Deno.test('localizarProspect: pelo id_externo, ou por contato (telefone com e sem o 9º dígito, email em qualquer caixa, @ do Instagram)', async () => {
  const { sb, ws } = cenario()
  assertEquals((await localizarProspect(sb, ws, { tipo: 'fechado', id_externo: P }))?.id, P)
  assertEquals((await localizarProspect(sb, ws, { tipo: 'fechado', contato: { canal: 'email', valor: 'ANA@clinica.COM' } }))?.id, P)
  assertEquals((await localizarProspect(sb, ws, { tipo: 'fechado', contato: { canal: 'instagram', valor: '@clinica' } }))?.id, P)
  assertEquals((await localizarProspect(sb, ws, { tipo: 'fechado', contato: { canal: 'whatsapp', valor: '5511987654321' } }))?.id, P)
  assertEquals((await localizarProspect(sb, ws, { tipo: 'fechado', contato: { canal: 'whatsapp', valor: '551187654321' } }))?.id, P, 'sem o 9º dígito')
  assertEquals(await localizarProspect(sb, ws, { tipo: 'fechado', contato: { canal: 'whatsapp', valor: '5521987654321' } }), null, 'mesmo final, outra cidade')
  assertEquals((await localizarProspect(sb, ws, { tipo: 'fechado', contato: { canal: 'instagram', valor: 'clinica' } }))?.id, P)
  assertEquals(await localizarProspect(sb, ws, { tipo: 'fechado', contato: { canal: 'email', valor: 'outra@clinica.com' } }), null)
  assertEquals(await localizarProspect(sb, ws, { tipo: 'fechado', id_externo: '22222222-2222-4222-8222-222222222222' }), null)
  assertEquals(await localizarProspect(sb, 'outro-workspace', { tipo: 'fechado', id_externo: P }), null, 'nunca de outro workspace')
})

Deno.test('localizarProspect: o "_" do email não vira curinga e confunde outro contato', async () => {
  const { sb, ws } = cenario({ email: 'a_b@x.com' })
  assertEquals(await localizarProspect(sb, ws, { tipo: 'fechado', contato: { canal: 'email', valor: 'axb@x.com' } }), null)
  assertEquals((await localizarProspect(sb, ws, { tipo: 'fechado', contato: { canal: 'email', valor: 'a_b@x.com' } }))?.id, P)
})

Deno.test('fechado: vira convertido, as propostas abertas são canceladas e a IA para; repetir não causa problema', async () => {
  const { sb, ws, db } = cenario()
  assertEquals(await aplicarAviso(sb, ws, { tipo: 'fechado', id_externo: P }), 'fechado')
  assertEquals(db.prospects[0].status, 'convertido')
  assertEquals(db.fila_acoes.map((f: any) => f.status), ['cancelada', 'cancelada', 'executada'], 'só as abertas são canceladas')
  assertEquals([db.prospect_estado[0].aguardando, db.prospect_estado[0].proxima_acao_em], ['nenhum', null])
  assertEquals(await aplicarAviso(sb, ws, { tipo: 'fechado', id_externo: P }), 'já estava fechado')
})

Deno.test('perdido: sem abordagem ativa (nada agendado), e pode vir depois de fechado', async () => {
  const { sb, ws, db } = cenario()
  assertEquals(await aplicarAviso(sb, ws, { tipo: 'perdido', id_externo: P }), 'perdido')
  assertEquals(db.prospects[0].status, 'perdido')
  assertEquals(db.prospect_estado[0].proxima_acao_em, null)
  assertEquals(await aplicarAviso(sb, ws, { tipo: 'perdido', id_externo: P }), 'já estava perdido')
  const fechado = cenario({ status: 'convertido' })
  assertEquals(await aplicarAviso(fechado.sb, fechado.ws, { tipo: 'perdido', id_externo: P }), 'perdido')
})

Deno.test('reaberto: só de "perdido"; volta a ser tratado como ativo, com o próximo passo na próxima janela comercial', async () => {
  const { sb, ws, db } = cenario({ status: 'perdido' })
  assertEquals(await aplicarAviso(sb, ws, { tipo: 'reaberto', id_externo: P }), 'reaberto')
  assertEquals(db.prospects[0].status, 'qualificado', 'tem lead qualificado: volta para qualificado')
  assert(db.prospect_estado[0].proxima_acao_em)
  const semLead = cenario({ status: 'perdido' }, { leads_qualificados: [] })
  await aplicarAviso(semLead.sb, semLead.ws, { tipo: 'reaberto', id_externo: P })
  assertEquals(semLead.db.prospects[0].status, 'engajado')
  const fechado = cenario({ status: 'convertido' })
  assertEquals(await aplicarAviso(fechado.sb, fechado.ws, { tipo: 'reaberto', id_externo: P }), 'ignorado: o lead não estava perdido')
  assertEquals(fechado.db.prospects[0].status, 'convertido', 'de "fechado" o Maestro não retoma sozinho')
})

Deno.test('descadastrado: entra na lista de supressão, sai da fila e o aviso NÃO volta ao CRM', async () => {
  const { sb, ws, db } = cenario()
  assertEquals(await aplicarAviso(sb, ws, { tipo: 'descadastrado', contato: { canal: 'whatsapp', valor: '5511987654321' } }), 'descadastrado')
  const tipos = db.supressoes.map((s: any) => s.tipo).sort()
  assert(tipos.includes('whatsapp') && tipos.includes('email'), `suprime todos os contatos do prospect: ${tipos}`)
  assertEquals(db.prospects[0].status, 'descartado')
  assertEquals(db.fila_acoes.filter((f: any) => f.status === 'cancelada').length, 2)
  assertEquals(db.crm_sincronizacao.length, 0, 'não devolve o descadastro ao CRM')
})

Deno.test('descadastrado: contato sem prospect também é suprimido (nunca será abordado depois)', async () => {
  const { sb, ws, db } = cenario()
  const r = await aplicarAviso(sb, ws, { tipo: 'descadastrado', contato: { canal: 'email', valor: 'desconhecido@x.com' } })
  assert(r.startsWith('contato suprimido'))
  assertEquals(db.supressoes.map((s: any) => s.valor), ['desconhecido@x.com'])
  assertEquals(db.prospects[0].status, 'qualificado', 'o prospect que não tem este contato não é tocado')
})

Deno.test('fechado, perdido e reaberto de lead que o Maestro não conhece são ignorados sem erro', async () => {
  const { sb, ws } = cenario()
  for (const tipo of ['fechado', 'perdido', 'reaberto'] as const) assertEquals(await aplicarAviso(sb, ws, { tipo, id_externo: '22222222-2222-4222-8222-222222222222' }), 'ignorado: lead não encontrado')
  assertEquals(await aplicarAviso(sb, ws, { tipo: 'teste' }), 'teste')
})
